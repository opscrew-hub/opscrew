// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts and Go templates for Docker CLI on remote host.
/**
 * Own Docker Swarm manager adapter over SSH (Feature 075, Wave 2C):
 * - Read-only inspection (`inspectSwarmHost`) checks Docker Swarm state (`docker info`), manager
 *   control (`ControlAvailable`), cluster and node IDs, existing stacks (`docker stack ls`), and
 *   Swarm services (`docker service ls`), without ever running `docker swarm init`.
 * - Hash-bound plans (`planSwarmDeploy`, `planSwarmRemove`, `swarmPlanHash`) bind the cluster ID,
 *   the node the stack keeps its data on, stack name, the SHA-256 of the stack YAML and of each
 *   settings file beside it, and the env key names the stack interpolates or names bare (never
 *   secret values).
 * - `applySwarmPlan` enforces the SHA-256 `approvedHash`, verifies the files' digests and exact
 *   `env` keys, and stops before any change unless the server is still a manager of the plan's
 *   Swarm. It streams secrets solely over stdin (base64-encoded per line, exported in memory —
 *   never written to disk as `stack.env` and never in CLI arguments), and executes
 *   `docker stack deploy -c <path> --with-registry-auth --prune --resolve-image always <stack>`.
 * - Teardown (`action: "remove"`) requires `allowDestroy: true` and typed `confirmStackName`.
 * - A credential rotation holds the app (`holdSwarmApp`, `.snapshots/.held`), which stops every
 *   other change of its stack, and runs its commands in the service's own container
 *   (`swarmServiceExec`), found by Swarm's labels each time, the values on stdin alone. Its end is
 *   written down (`releaseSwarmApp`, `.snapshots/.rotated`), which stops a deploy planned before it.
 */
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import {
  canonicalJson,
  HOLD_FILE,
  isPlanHash,
  OpsCrewError,
  sha256Hex,
  zodIssues,
} from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import { buildScript, shellQuote } from "./shell";
import { DEAD_HOLD } from "./swarm-hold";
import { swarmScaleRecordPath } from "./swarm-snapshots";

/** Schema version of {@link SwarmHostPlan}. */
export const SWARM_HOST_PLAN_VERSION = 1;

const SwarmAppNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, { message: "must be a lowercase app name" });

const SWARM_STACK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SWARM_SERVICE_PART_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const SWARM_SERVICE_FULL_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const SWARM_LOG_SINCE_RE = /^\d{1,12}(\.\d{9})?$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_STACK_BYTES = 64 * 1024;
const MAX_ENV_VALUE_BYTES = 64 * 1024;
const INSPECT_TIMEOUT_MS = 30_000;
const LOGS_TIMEOUT_MS = 60_000;
const DEPLOY_TIMEOUT_MS = 5 * 60_000;
/** How long one command of a rotation may take in a service's container. */
const EXEC_TIMEOUT_MS = 2 * 60_000;
/** How often a deploy is sent while Swarm refuses it as "update out of sequence". */
const DEPLOY_TRIES = 5;

const SECTION_SWARM = "---OPSCREW_SWARM_INFO---";
const SECTION_STACKS = "---OPSCREW_SWARM_STACKS---";
const SECTION_SERVICES = "---OPSCREW_SWARM_SERVICES---";
const SECTION_SERVICE_PORTS = "---OPSCREW_SWARM_SERVICE_PORTS---";
const SECTION_COMPOSE = "---OPSCREW_SWARM_COMPOSE---";
const COMPOSE_CHECK_FAILED = "---OPSCREW_SWARM_COMPOSE_FAILED---";

/** Where a stack's settings files lie, relative to the stack file's folder: `configs/<key>`. */
const CONFIG_PATH_RE = /^configs\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Exit status of a script whose server is no longer an active manager of the plan's Swarm. */
const NOT_THE_PLANS_SWARM = 3;
/** Exit status of a script that found another deploy of the app at work ({@link TURN_GUARD}). */
const ANOTHER_DEPLOY = 4;
/** Exit status of a script that would stop a release command another deploy started. */
const RELEASE_RUNS = 5;
/** Exit status of a script that never got the lock ({@link TURN_LOCK}). */
const LOCKED = 6;
/** Exit status of a script that found the app held by a rotation other than its own. */
const HELD = 7;
/** How long a script waits for that lock, well within what SSH gives it. */
const LOCK_SECONDS = 60;
/** The line that ends the values on a deploy's input; no variable has such a name. */
const VALUES_END = ".";

/**
 * The first lines of every script that changes the Swarm: it goes on only while this server is an
 * active manager of the Swarm the plan was approved for (`CLUSTER_ID`).
 */
const SWARM_GUARD = `
_swarm="$(docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}}')"
if [ "$_swarm" != "active true $CLUSTER_ID" ]; then
  echo "This server is no longer a manager of the Docker Swarm the plan was approved for." >&2
  exit ${NOT_THE_PLANS_SWARM}
fi
`;

/** The Go template that prints a service's environment variable `name`, one without `=` in it. */
const variable = (name: "OPSCREW_RUN" | "OPSCREW_RELEASE") =>
  `{{range .Spec.TaskTemplate.ContainerSpec.Env}}{{$pair := split . "="}}{{if eq (index $pair 0) "${name}"}}{{index $pair 1}}{{end}}{{end}}`;

/**
 * The SHA-256 of the task settings on its input, the same for a service and its tasks: Docker shows
 * a service with the defaults its file left out (Docker's `InterpolateService`) and a task without
 * them, so they are left out here.
 */
const DIGEST = `
_digest() {
  sed -e 's/,"StopGracePeriod":10000000000//' -e 's/,"DNSConfig":{}//' -e 's/,"Resources":{}//' -e 's/,"Delay":5000000000//' -e 's/,"RestartPolicy":{"Condition":"any","MaxAttempts":0}//' -e 's/,"Placement":{}//' -e 's/,"Runtime":"container"//' | sha256sum | cut -d ' ' -f 1
}
`;

/**
 * Goes on only while no credential rotation, snapshot, or restore holds the app (`HOLD_FILE`), or
 * the one `HOLDER` names does (#631, S4): a deploy between its steps would give the app values
 * being replaced or race with scaled-down services / a partial restore. The hold of a snapshot that was
 * cut off before it stopped anything stops no deploy, and goes when this one has the lock.
 * Emits non-secret marker lines on stderr (`__OPSCREW_HELD_BY__=` and `__OPSCREW_PARTIAL_RESTORE__=`)
 * so `checkTurn` reports the exact reason (never blaming a rotation for a snapshot/restore hold).
 */
const HOLD_GUARD = `${DEAD_HOLD}
if _dead_hold "$HOLD_FILE"; then
  [ "\${_locked:-}" != 1 ] || rm -f "$HOLD_FILE" "$HOLD_FILE-alive"
elif [ -e "$HOLD_FILE" ]; then
  _held_by="$(cat "$HOLD_FILE" 2>/dev/null || true)"
  if [ -z "$HOLDER" ] || [ "$_held_by" != "$HOLDER" ]; then
    printf '__OPSCREW_HELD_BY__=%s\\n' "$_held_by" >&2
    _scale_rec="$(dirname "$HOLD_FILE")/.swarm-scale"
    if [ -f "$_scale_rec" ] && grep -q '^# status=partial-restore$' "$_scale_rec"; then
      _partial_vols="$(sed -n 's/^# partial-volumes=//p' "$_scale_rec" | head -n 1)"
      printf '__OPSCREW_PARTIAL_RESTORE__=%s\\n' "$_partial_vols" >&2
    fi
    exit ${HELD}
  fi
fi
`;

/**
 * Goes on only while the last rotation that ended is still the one the deploy saw (`ROTATED`, see
 * {@link lastSwarmRotation}): its values are from before a newer one.
 */
const ROTATED_GUARD = `
_rotated=""
[ ! -e "$ROTATED_FILE" ] || _rotated="$(cat "$ROTATED_FILE")"
[ "$_rotated" = "$ROTATED" ] || exit ${ANOTHER_DEPLOY}
`;

/**
 * Goes on only while it is this deploy's turn (#619): the highest `OPSCREW_RUN` of the stack is
 * `LAST_RUN`, and, before the deploy's first change (`STARTED` is `false`), no release command of
 * another deploy runs or is about to, which any new stack file would stop halfway: a `release` that
 * holds the command counts as running until a task of its present settings has ended, unless it was
 * scaled to none. Read-only; the values it looks at stay on the manager, and a read that fails stops
 * the script.
 */
const TURN_GUARD = `${DIGEST}${HOLD_GUARD}${ROTATED_GUARD}
_ids="$(docker service ls --quiet --filter "label=com.docker.stack.namespace=$STACK_NAME")"
_last=0
for _id in $_ids; do
  _run="$(docker service inspect --format '${variable("OPSCREW_RUN")}' "$_id")"
  case "$_run" in "" | *[!0-9]*) ;; *) [ "$_run" -le "$_last" ] || _last="$_run" ;; esac
done
if [ "$STARTED" = false ]; then
  for _id in $_ids; do
    _release="$(docker service inspect --format '${variable("OPSCREW_RELEASE")}' "$_id")"
    [ "$_release" = run ] || continue
    _tasks="$(docker service ps --format '{{.DesiredState}} {{.CurrentState}}' "$_id")"
    if printf '%s\\n' "$_tasks" | grep -Eq '^(Running|Ready|Accepted) (New|Pending|Assigned|Accepted|Ready|Preparing|Starting|Running)( |$)'; then
      exit ${RELEASE_RUNS}
    fi
    _copies="$(docker service inspect --format '{{.Spec.Mode.Replicated.Replicas}}' "$_id")"
    [ "$_copies" != 0 ] || continue
    _spec="$(docker service inspect --format '{{json .Spec.TaskTemplate}}' "$_id")"
    _spec="$(printf '%s\\n' "$_spec" | _digest)"
    _over=false
    _tasks="$(docker service ps --quiet --no-trunc "$_id")"
    for _task in $_tasks; do
      _made="$(docker inspect --type task --format '{{json .Spec}}' "$_task")"
      _made="$(printf '%s\\n' "$_made" | _digest)"
      [ "$_made" != "$_spec" ] || _over=true
    done
    [ "$_over" = true ] || exit ${RELEASE_RUNS}
  done
fi
[ "$_last" = "$LAST_RUN" ] || exit ${ANOTHER_DEPLOY}
`;

/** The file beside the stack file that {@link TURN_LOCK} locks. */
const LOCK_NAME = ".swarm.lock";

/**
 * Lets one script of the app at a time look whose turn it is and change its stack. It gives up
 * after {@link LOCK_SECONDS}: one that waited on would change the stack after its user was told that
 * it failed. Asked again each second, since BusyBox's `flock` knows no time limit.
 */
const TURN_LOCK = `
if command -v flock > /dev/null 2>&1; then
  exec 9> "$LOCK_FILE"
  _tries=${LOCK_SECONDS}
  until flock -n 9; do
    [ "$_tries" -gt 0 ] || exit ${LOCKED}
    _tries=$((_tries - 1))
    sleep 1
  done
  _locked=1
fi
`;

/** Goes on only while each of `FILES` (`<sha256> <path> …`) is as OpsCrew wrote or read it. */
const SAME_FILES = `
set -- $FILES
while [ $# -gt 1 ]; do
  [ "$(sha256sum < "$2" | cut -d ' ' -f 1)" = "$1" ] || exit ${ANOTHER_DEPLOY}
  shift 2
done
`;

/**
 * Names a stack's value may not have over SSH, compared whatever their case: what the deploy's
 * shell, the Docker CLI or its Go runtime read (another Docker daemon, other programs or libraries,
 * another way to split the input, a proxy or certificate authorities for the registry), and every
 * variable the deploy script itself uses from its first value on, which a test compares.
 */
const HIJACKING_NAMES = new Set([
  "PATH",
  "IFS",
  "ENV",
  "BASH_ENV",
  "CDPATH",
  "HOME",
  "SHELL",
  "PS4",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GODEBUG",
  "STACK_NAME",
  "STACK_FILE",
  "CLUSTER_ID",
  "_SWARM",
  "_K",
  "_B64",
  "_V",
  "_WHOLE",
  "_TRY",
  "_OUT",
]);
const HIJACKING_PREFIXES = ["DOCKER_", "LD_"];

/** Blocking finding from inspecting or planning a user's own Docker Swarm manager. */
export const SwarmFindingCodeSchema = z.enum([
  "swarm-inactive",
  "swarm-worker-node",
  "swarm-cluster-id-missing",
  "swarm-node-id-missing",
  "stack-name-taken",
  "ports-taken",
  "stack-not-found",
  "compose-app-running",
  "compose-app-check-failed",
]);
export type SwarmFindingCode = z.infer<typeof SwarmFindingCodeSchema>;

export const SwarmFindingSchema = z.strictObject({
  code: SwarmFindingCodeSchema,
  message: z.string().min(1),
  hint: z.string().min(1),
});
export type SwarmFinding = z.infer<typeof SwarmFindingSchema>;

export const SwarmStackEntrySchema = z.strictObject({
  name: z.string().min(1),
  services: z.number().int().nonnegative(),
});
export type SwarmStackEntry = z.infer<typeof SwarmStackEntrySchema>;

export const SwarmPublishedPortSchema = z.strictObject({
  port: z.number().int().min(1).max(65_535),
  protocol: z.enum(["tcp", "udp"]),
});
export type SwarmPublishedPort = z.infer<typeof SwarmPublishedPortSchema>;

export const SwarmServiceEntrySchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  stack: z.string().optional(),
  replicas: z.string(),
  publishedPorts: z.array(z.number().int().positive()),
  publishedPortSpecs: z.array(SwarmPublishedPortSchema).optional(),
});
export type SwarmServiceEntry = z.infer<typeof SwarmServiceEntrySchema>;

export const SwarmHostFactsSchema = z.strictObject({
  active: z.boolean(),
  controlAvailable: z.boolean(),
  clusterId: z.string().min(1).optional(),
  /** The inspected node's id (`Swarm.NodeID`): the stack keeps its data on this node. */
  nodeId: z.string().min(1).optional(),
  nodes: z.number().int().nonnegative().optional(),
  managers: z.number().int().nonnegative().optional(),
  stacks: z.array(SwarmStackEntrySchema),
  services: z.array(SwarmServiceEntrySchema),
  /** Working directories of running standalone Docker Compose `app` containers (not Swarm tasks). */
  composeAppDirs: z.array(z.string().min(1)).optional(),
  /** True when `docker ps` failed while checking for standalone Compose `app` containers. */
  composeCheckFailed: z.literal(true).optional(),
  findings: z.array(SwarmFindingSchema),
});
export type SwarmHostFacts = z.infer<typeof SwarmHostFactsSchema>;

const DockerSwarmInfoSchema = z.object({
  NodeID: z.string().optional(),
  LocalNodeState: z.string().optional(),
  ControlAvailable: z.boolean().optional(),
  Nodes: z.number().int().nonnegative().optional(),
  Managers: z.number().int().nonnegative().optional(),
  Cluster: z.object({ ID: z.string().optional() }).nullable().optional(),
});

const DockerStackRowSchema = z.object({
  Name: z.string().min(1),
  Services: z.union([z.number(), z.string()]),
});

const DockerServiceRowSchema = z.object({
  ID: z.string().min(1),
  Name: z.string().min(1),
  Replicas: z.string().default("0/0"),
  Ports: z.string().default(""),
});

const DockerPortConfigSchema = z.object({
  PublishedPort: z.number().int().optional(),
  Protocol: z.string().optional(),
  PublishMode: z.string().optional(),
});

const DockerServicePortsRowSchema = z.object({
  ID: z.string().min(1),
  EndpointPorts: z.array(DockerPortConfigSchema).nullable().optional(),
  SpecPorts: z.array(DockerPortConfigSchema).nullable().optional(),
});

const MAX_PORT_RANGE_SPAN = 1024;

/**
 * Extracts published host/ingress TCP/UDP `(port, protocol)` pairs from Docker's `Ports` summary
 * (`*:80->80/tcp, *:443->443/tcp, *:443->443/udp`, including consecutive ranges like
 * `*:7777-7778->7777-7778/udp`), distinguishing `tcp` vs `udp` (FR-11322).
 */
export function parseSwarmPublishedPorts(portsText: string): SwarmPublishedPort[] {
  const seen = new Map<string, SwarmPublishedPort>();
  for (const match of portsText.matchAll(/:(\d+)(?:-(\d+))?->\d+(?:-\d+)?(?:\/(tcp|udp))?/gi)) {
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 1 ||
      end > 65_535 ||
      end < start ||
      end - start > MAX_PORT_RANGE_SPAN
    ) {
      continue;
    }
    const protocol: "tcp" | "udp" = match[3]?.toLowerCase() === "udp" ? "udp" : "tcp";
    for (let port = start; port <= end; port += 1) {
      const key = `${port}/${protocol}`;
      if (!seen.has(key)) seen.set(key, { port, protocol });
    }
  }
  return [...seen.values()].sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
}

/** Read-only shell script that inspects Docker Swarm status, stacks, and services. */
export const SWARM_INSPECT_SCRIPT = buildScript(
  "swarm-inspect",
  {},
  `
echo ${shellQuote(SECTION_SWARM)}
docker info --format '{{json .Swarm}}'
echo ${shellQuote(SECTION_STACKS)}
docker stack ls --format '{{json .}}' 2>/dev/null || true
echo ${shellQuote(SECTION_SERVICES)}
docker service ls --format '{{json .}}' 2>/dev/null || true
echo ${shellQuote(SECTION_SERVICE_PORTS)}
_svc_ids="$(docker service ls --quiet 2>/dev/null || true)"
if [ -n "$_svc_ids" ]; then
  docker service inspect --format '{"ID":{{json .ID}},"EndpointPorts":{{json .Endpoint.Ports}},"SpecPorts":{{json .Spec.EndpointSpec.Ports}}}' $_svc_ids 2>/dev/null || true
fi
echo ${shellQuote(SECTION_COMPOSE)}
if ! docker ps --filter 'label=com.docker.compose.service=app' --format '{{.Label "com.docker.compose.project.working_dir"}}|{{.Label "com.docker.swarm.service.id"}}' 2>/dev/null; then
  echo ${shellQuote(COMPOSE_CHECK_FAILED)}
fi
`,
  { tolerant: true },
);

function parseJsonLines<T>(block: string, schema: z.ZodType<T>, label: string): T[] {
  const out: T[] = [];
  for (const line of block.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `OpsCrew could not parse JSON from ${label} on the Swarm manager.`,
      );
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Unexpected ${label} output: ${zodIssues(parsed.error, 2)}`,
      );
    }
    out.push(parsed.data);
  }
  return out;
}

/** Parses the stdout of {@link SWARM_INSPECT_SCRIPT} into validated {@link SwarmHostFacts}. */
export function parseSwarmInspectOutput(stdout: string): SwarmHostFacts {
  const swarmIdx = stdout.indexOf(SECTION_SWARM);
  const stacksIdx = stdout.indexOf(SECTION_STACKS);
  const servicesIdx = stdout.indexOf(SECTION_SERVICES);
  const servicePortsIdx = stdout.indexOf(SECTION_SERVICE_PORTS);
  const composeIdx = stdout.indexOf(SECTION_COMPOSE);
  if (swarmIdx === -1 || stacksIdx === -1 || servicesIdx === -1) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew received incomplete output while inspecting Docker Swarm over SSH.",
      { hint: "Check that Docker is installed and the login can run `docker info`." },
    );
  }
  const swarmBlock = stdout.slice(swarmIdx + SECTION_SWARM.length, stacksIdx).trim();
  const stacksBlock = stdout.slice(stacksIdx + SECTION_STACKS.length, servicesIdx).trim();
  const servicesEnd =
    servicePortsIdx !== -1 ? servicePortsIdx : composeIdx !== -1 ? composeIdx : stdout.length;
  const servicesBlock = stdout.slice(servicesIdx + SECTION_SERVICES.length, servicesEnd).trim();
  const servicePortsBlock =
    servicePortsIdx === -1
      ? ""
      : stdout
          .slice(
            servicePortsIdx + SECTION_SERVICE_PORTS.length,
            composeIdx === -1 ? stdout.length : composeIdx,
          )
          .trim();
  const composeBlock =
    composeIdx === -1 ? "" : stdout.slice(composeIdx + SECTION_COMPOSE.length).trim();

  const swarmRows = parseJsonLines(swarmBlock, DockerSwarmInfoSchema, "docker info");
  const info = swarmRows[0];
  if (info === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew received no Swarm information from `docker info` on the host.",
      { hint: "Check that Docker is running and the login has Docker access." },
    );
  }

  const active = info.LocalNodeState === "active";
  const controlAvailable = info.ControlAvailable === true;
  const clusterId = info.Cluster?.ID?.trim() || undefined;
  const nodeId = info.NodeID?.trim() || undefined;
  const findings: SwarmFinding[] = [];

  if (!active) {
    findings.push({
      code: "swarm-inactive",
      message: "Docker Swarm is not active on this server.",
      hint: "Initialize or join your Docker Swarm cluster yourself (`docker swarm init`), or deploy in standalone Compose mode instead. OpsCrew never initializes Swarm clusters.",
    });
  } else if (!controlAvailable) {
    findings.push({
      code: "swarm-worker-node",
      message: "This server is a Docker Swarm worker node, which cannot deploy Swarm stacks.",
      hint: "Connect OpsCrew to a Swarm manager node instead, then run the command again.",
    });
  } else if (clusterId === undefined) {
    findings.push({
      code: "swarm-cluster-id-missing",
      message: "Docker did not report a Swarm cluster ID on this manager node.",
      hint: "Check `docker info` on the manager node and ensure Swarm is healthy.",
    });
  } else if (nodeId === undefined) {
    findings.push({
      code: "swarm-node-id-missing",
      message:
        "Docker did not report this manager's Swarm node id, so OpsCrew cannot keep the app's data on this node.",
      hint: "Check `docker info` on the manager node and ensure Swarm is healthy.",
    });
  }

  const stacks: SwarmStackEntry[] =
    active && controlAvailable
      ? parseJsonLines(stacksBlock, DockerStackRowSchema, "docker stack ls")
          .map((row) => ({
            name: row.Name,
            services: Math.max(0, Number.parseInt(String(row.Services), 10) || 0),
          }))
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];

  const inspectedPortsById = new Map<string, SwarmPublishedPort[]>();
  if (active && controlAvailable && servicePortsBlock !== "") {
    for (const row of parseJsonLines(
      servicePortsBlock,
      DockerServicePortsRowSchema,
      "docker service inspect",
    )) {
      const seen = new Map<string, SwarmPublishedPort>();
      for (const cfg of [...(row.EndpointPorts ?? []), ...(row.SpecPorts ?? [])]) {
        const port = cfg.PublishedPort;
        if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65_535) continue;
        const protocol: "tcp" | "udp" = cfg.Protocol?.toLowerCase() === "udp" ? "udp" : "tcp";
        const key = `${port}/${protocol}`;
        if (!seen.has(key)) seen.set(key, { port, protocol });
      }
      inspectedPortsById.set(row.ID, [...seen.values()]);
    }
  }

  const stackNames = new Set(stacks.map((s) => s.name));
  const services: SwarmServiceEntry[] =
    active && controlAvailable
      ? parseJsonLines(servicesBlock, DockerServiceRowSchema, "docker service ls")
          .map((row) => {
            const prefix = row.Name.includes("_") ? row.Name.split("_", 1)[0] : undefined;
            const stack = prefix !== undefined && stackNames.has(prefix) ? prefix : undefined;
            const merged = new Map<string, SwarmPublishedPort>();
            for (const entry of [
              ...parseSwarmPublishedPorts(row.Ports),
              ...(inspectedPortsById.get(row.ID) ?? []),
            ]) {
              merged.set(`${entry.port}/${entry.protocol}`, entry);
            }
            const publishedPortSpecs = [...merged.values()].sort(
              (a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol),
            );
            const publishedPorts = [...new Set(publishedPortSpecs.map((entry) => entry.port))].sort(
              (a, b) => a - b,
            );
            return {
              id: row.ID,
              name: row.Name,
              ...(stack !== undefined && { stack }),
              replicas: row.Replicas,
              publishedPorts,
              publishedPortSpecs,
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];

  const composeLines = composeBlock
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const composeCheckFailed = composeLines.includes(COMPOSE_CHECK_FAILED);
  const composeAppDirs = [
    ...new Set(
      composeLines.flatMap((line) => {
        if (line === COMPOSE_CHECK_FAILED) return [];
        const [workingDir = "", swarmServiceId = ""] = line.split("|");
        return workingDir !== "" && swarmServiceId === "" ? [workingDir] : [];
      }),
    ),
  ].sort();

  return SwarmHostFactsSchema.parse({
    active,
    controlAvailable,
    ...(clusterId !== undefined && { clusterId }),
    ...(nodeId !== undefined && { nodeId }),
    ...(info.Nodes !== undefined && { nodes: info.Nodes }),
    ...(info.Managers !== undefined && { managers: info.Managers }),
    stacks,
    services,
    ...(composeAppDirs.length > 0 ? { composeAppDirs } : {}),
    ...(composeCheckFailed ? { composeCheckFailed: true as const } : {}),
    findings,
  });
}

/** Inspects a user's own Docker Swarm manager over SSH (strictly read-only). */
export async function inspectSwarmHost(remote: RemoteExec): Promise<SwarmHostFacts> {
  const result = await remote.run(`sh -c ${shellQuote(SWARM_INSPECT_SCRIPT)}`, {
    timeoutMs: INSPECT_TIMEOUT_MS,
  });
  if (result.timedOut || result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to inspect Docker Swarm on the host (${result.timedOut ? "timed out" : `exit code ${result.exitCode}`}).`,
      { hint: "Check SSH connectivity and that the login can run `docker info`." },
    );
  }
  return parseSwarmInspectOutput(result.stdout);
}

/** One line of {@link swarmServiceEnv}'s script: a service's name and its `NAME=value` entries. */
const SwarmServiceEnvSchema = z.object({
  name: z.string().min(1),
  env: z.array(z.string()).nullable(),
});

/**
 * The environment of each service of the stack `stack`, by service name (`<stack>_<service>`),
 * strictly read-only. It holds the app's secrets: compare them, never show or record them
 * elsewhere than in the app's private values.
 */
export async function swarmServiceEnv(
  remote: RemoteExec,
  stack: string,
): Promise<Map<string, Map<string, string>>> {
  const script = buildScript(
    "swarm-service-env",
    { STACK: stack },
    `
ids="$(docker service ls --quiet --filter "label=com.docker.stack.namespace=$STACK")"
[ -n "$ids" ] || exit 0
docker service inspect --format '{"name":{{json .Spec.Name}},"env":{{json .Spec.TaskTemplate.ContainerSpec.Env}}}' $ids
`,
  );
  const result = await remote.run(`sh -c ${shellQuote(script)}`, { timeoutMs: INSPECT_TIMEOUT_MS });
  if (result.timedOut || result.exitCode !== 0) {
    // Never the output: it may hold values.
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to read the settings of the app's Docker Swarm services (${result.timedOut ? "timed out" : `exit code ${result.exitCode}`}). Nothing was changed.`,
      { hint: "Check SSH connectivity and that the login can run `docker service inspect`." },
    );
  }
  return new Map(
    result.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => {
        const service = parseServiceEnv(line);
        const pairs = (service.env ?? []).flatMap((entry): [string, string][] => {
          const at = entry.indexOf("=");
          return at < 1 ? [] : [[entry.slice(0, at), entry.slice(at + 1)]];
        });
        return [service.name, new Map(pairs)];
      }),
  );
}

/**
 * Whether the manager can read `image` (`<name>@sha256:…`) in its registry, with the registry login
 * the SSH user's Docker has there, which the deploy hands on to the nodes (`--with-registry-auth`):
 * `denied` when the registry refuses it, `missing` when it has no such image, `unknown` when the
 * manager couldn't ask (no network, an old Docker). Pulls nothing and shows none of Docker's output.
 */
export async function swarmImageAccess(
  remote: RemoteExec,
  image: string,
): Promise<"ok" | "denied" | "missing" | "unknown"> {
  const script = buildScript(
    "swarm-image-access",
    { IMAGE: image },
    `
if out="$(docker manifest inspect "$IMAGE" 2>&1 >/dev/null)"; then
  echo ok
else
  case "$out" in
    *denied* | *unauthorized* | *"authentication required"* | *"no basic auth credentials"* | *orbidden*) echo denied ;;
    *"no such manifest"* | *"manifest unknown"* | *"not found"*) echo missing ;;
    *) echo unknown ;;
  esac
fi
`,
  );
  const result = await remote.run(`sh -c ${shellQuote(script)}`, { timeoutMs: INSPECT_TIMEOUT_MS });
  const answer = result.timedOut || result.exitCode !== 0 ? "" : result.stdout.trim();
  return answer === "ok" || answer === "denied" || answer === "missing" ? answer : "unknown";
}

/** What one service of a stack runs, and how Swarm's last update of it went. */
export interface SwarmServiceVersion {
  /** `<stack>_<service>`. */
  name: string;
  /** The image it is set to now, with its digest: the earlier one again once Swarm went back. */
  image: string;
  /** Swarm's `UpdateStatus.State` (`completed`, `updating`, `paused`, `rollback_completed`, …); absent before its first update. */
  update?: string;
}

const SwarmServiceVersionSchema = z.object({
  name: z.string().min(1),
  image: z.string().min(1),
  update: z.string(),
});

/** What a service of a stack keeps from one deploy to the next: whether it runs, and its volumes. */
export interface SwarmServiceUse {
  /** `<stack>_<service>`. */
  name: string;
  image: string;
  /** Whether it should have a task: not one that was scaled to 0. */
  runs: boolean;
  /** The Docker volumes it writes to. */
  writes: string[];
  /** The names of its own labels, without Docker's. */
  labels: string[];
}

const SwarmServiceUseSchema = z.object({
  name: z.string().min(1),
  image: z.string().min(1),
  replicas: z.number().int().nonnegative().nullable(),
  writes: z.string(),
  labels: z.string(),
});

/** {@link SwarmServiceUse} of each service of the stack `stack`, strictly read-only. */
export async function swarmServiceUses(
  remote: RemoteExec,
  stack: string,
): Promise<SwarmServiceUse[]> {
  const script = buildScript(
    "swarm-uses",
    { STACK: stack },
    `
ids="$(docker service ls --quiet --filter "label=com.docker.stack.namespace=$STACK")"
[ -n "$ids" ] || exit 0
docker service inspect --format '{"name":{{json .Spec.Name}},"image":{{json .Spec.TaskTemplate.ContainerSpec.Image}},"replicas":{{if .Spec.Mode.Replicated}}{{json .Spec.Mode.Replicated.Replicas}}{{else}}null{{end}},"writes":"{{range .Spec.TaskTemplate.ContainerSpec.Mounts}}{{if and (eq .Type "volume") (not .ReadOnly)}}{{.Source}} {{end}}{{end}}","labels":"{{range $name, $value := .Spec.Labels}}{{$name}} {{end}}"}' $ids
`,
  );
  const result = await remote.run(`sh -c ${shellQuote(script)}`, { timeoutMs: INSPECT_TIMEOUT_MS });
  const words = (text: string) => text.split(" ").filter((word) => word !== "");
  try {
    if (result.timedOut || result.exitCode !== 0) throw new Error("not read");
    return result.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => {
        const { name, image, replicas, writes, labels } = SwarmServiceUseSchema.parse(
          JSON.parse(line),
        );
        return {
          name,
          image,
          runs: replicas !== 0,
          writes: words(writes),
          labels: words(labels).filter((label) => !label.startsWith("com.docker.")),
        };
      });
  } catch {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew could not read which of the app's Docker Swarm services run and which volumes they use. Nothing was changed.",
      { hint: "Check SSH connectivity and that the login can run `docker service inspect`." },
    );
  }
}

/** A network of a stack as the Swarm has it. */
export interface SwarmNetwork {
  /** `<stack>_<network>`. */
  name: string;
  /** Its traffic between the nodes is encrypted (the overlay driver's option `encrypted`). */
  encrypted: boolean;
}

const SwarmNetworkSchema = z.object({
  name: z.string().min(1),
  options: z.record(z.string(), z.string()).nullable(),
});

/** Each network of the stack `stack` the Swarm has now, strictly read-only. */
export async function swarmNetworks(remote: RemoteExec, stack: string): Promise<SwarmNetwork[]> {
  const script = buildScript(
    "swarm-networks",
    { STACK: stack },
    `
ids="$(docker network ls --quiet --filter "label=com.docker.stack.namespace=$STACK")"
[ -n "$ids" ] || exit 0
docker network inspect --format '{"name":{{json .Name}},"options":{{json .Options}}}' $ids
`,
  );
  const result = await remote.run(`sh -c ${shellQuote(script)}`, { timeoutMs: INSPECT_TIMEOUT_MS });
  try {
    if (result.timedOut || result.exitCode !== 0) throw new Error("not read");
    return result.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => {
        const { name, options } = SwarmNetworkSchema.parse(JSON.parse(line));
        // The driver looks only for the option's name: `encrypted: ""` encrypts too.
        return { name, encrypted: Object.hasOwn(options ?? {}, "encrypted") };
      });
  } catch {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew could not read the networks of the app's stack on your Docker Swarm. Nothing was changed.",
      { hint: "Check SSH connectivity and that the login can run `docker network inspect`." },
    );
  }
}

/** The image and the last update's state of each service of the stack `stack`, strictly read-only. */
export async function swarmServiceVersions(
  remote: RemoteExec,
  stack: string,
): Promise<SwarmServiceVersion[]> {
  const script = buildScript(
    "swarm-versions",
    { STACK: stack },
    `
ids="$(docker service ls --quiet --filter "label=com.docker.stack.namespace=$STACK")"
[ -n "$ids" ] || exit 0
docker service inspect --format '{"name":{{json .Spec.Name}},"image":{{json .Spec.TaskTemplate.ContainerSpec.Image}},"update":"{{if .UpdateStatus}}{{.UpdateStatus.State}}{{end}}"}' $ids
`,
  );
  const result = await remote.run(`sh -c ${shellQuote(script)}`, { timeoutMs: INSPECT_TIMEOUT_MS });
  try {
    if (result.timedOut || result.exitCode !== 0) throw new Error("not read");
    return result.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => {
        const { name, image, update } = SwarmServiceVersionSchema.parse(JSON.parse(line));
        return { name, image, ...(update === "" ? {} : { update }) };
      });
  } catch {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew could not read which version the app's Docker Swarm services run. Nothing was changed.",
      { hint: "Check SSH connectivity and that the login can run `docker service inspect`." },
    );
  }
}

/** One task of a service: a container Swarm made for it, on any node. */
export interface SwarmTask {
  id: string;
  /** Swarm's `Status.State`: `running` only once its health check passed, `complete`, `failed`, … */
  state: string;
  /** The command's exit code, once it ended. */
  exitCode?: number;
  /** What Docker says of a task that didn't start or failed. */
  error?: string;
  /** Whether it was made from the service's settings as they are now, not from earlier ones. */
  current: boolean;
}

/** How one service of a stack is doing. */
export interface SwarmServiceState {
  /** `<stack>_<service>`. */
  name: string;
  /** The tasks it should have. */
  replicas: number;
  /** Swarm's `UpdateStatus.State`; absent before its first update. */
  update?: string;
  /** Its `OPSCREW_RUN`, for a service that runs once per deploy. */
  run?: string;
  /** Its `OPSCREW_RELEASE`: `run` while it holds the release command, `skip` at rest. */
  release?: string;
  tasks: SwarmTask[];
}

const SwarmServiceStateSchema = z.object({
  name: z.string().min(1),
  replicas: z.number().int().nonnegative().nullable(),
  update: z.string(),
  run: z.string(),
  release: z.string(),
});
const SwarmTaskSchema = z.object({
  id: z.string().regex(/^[a-z0-9]{25}$/),
  state: z.string().min(1),
  exit: z.number().int().nullable(),
  error: z.string(),
});

/**
 * The state of each service of the stack `stack` and of its tasks, strictly read-only; `undefined`
 * when the manager gave no whole answer, as when a task went while it was read. A task's and its
 * service's settings are compared by their SHA-256, made on the manager: no value of them leaves
 * it but the run number and whether `release` is at rest.
 */
export async function swarmStackState(
  remote: RemoteExec,
  stack: string,
): Promise<SwarmServiceState[] | undefined> {
  const script = buildScript(
    "swarm-state",
    { STACK: stack },
    `${DIGEST}
for _id in $(docker service ls --quiet --filter "label=com.docker.stack.namespace=$STACK"); do
  printf 'service '
  docker service inspect --format '{"name":{{json .Spec.Name}},"replicas":{{if .Spec.Mode.Replicated}}{{json .Spec.Mode.Replicated.Replicas}}{{else}}null{{end}},"update":"{{if .UpdateStatus}}{{.UpdateStatus.State}}{{end}}","run":"${variable("OPSCREW_RUN")}","release":"${variable("OPSCREW_RELEASE")}"}' "$_id"
  printf 'spec %s\\n' "$(docker service inspect --format '{{json .Spec.TaskTemplate}}' "$_id" | _digest)"
  for _task in $(docker service ps --quiet --no-trunc "$_id"); do
    printf 'task '
    docker inspect --type task --format '{"id":{{json .ID}},"state":{{json .Status.State}},"exit":{{if .Status.ContainerStatus}}{{json .Status.ContainerStatus.ExitCode}}{{else}}null{{end}},"error":{{json .Status.Err}}}' "$_task"
    printf 'made %s\\n' "$(docker inspect --type task --format '{{json .Spec}}' "$_task" | _digest)"
  done
done
echo end
`,
  );
  const result = await remote.run(`sh -c ${shellQuote(script)}`, { timeoutMs: INSPECT_TIMEOUT_MS });
  if (result.timedOut || result.exitCode !== 0) return undefined;
  const services: SwarmServiceState[] = [];
  let spec = "";
  try {
    const lines = result.stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
    if (lines.pop() !== "end") return undefined;
    for (const line of lines) {
      const kind = line.slice(0, line.indexOf(" "));
      const rest = line.slice(kind.length + 1);
      const service = services.at(-1);
      if (kind === "service") {
        const { name, replicas, update, run, release } = SwarmServiceStateSchema.parse(
          JSON.parse(rest),
        );
        services.push({
          name,
          replicas: replicas ?? 1,
          ...(update === "" ? {} : { update }),
          ...(run === "" ? {} : { run }),
          ...(release === "" ? {} : { release }),
          tasks: [],
        });
      } else if (kind === "spec") {
        spec = rest;
      } else if (kind === "task") {
        const { id, state, exit, error } = SwarmTaskSchema.parse(JSON.parse(rest));
        service?.tasks.push({
          id,
          state,
          ...(exit === null ? {} : { exitCode: exit }),
          ...(error === "" ? {} : { error }),
          current: false,
        });
      } else if (kind === "made") {
        const task = service?.tasks.at(-1);
        if (task !== undefined) task.current = rest === spec;
      }
    }
  } catch {
    return undefined;
  }
  return services;
}

/**
 * Reads the live configured replica counts of every replicated service in `stack` on the Swarm
 * manager (read-only), keyed by the service name without `<stack>_` prefix (e.g. `{ app: 3, jobs: 2 }`).
 * Fails closed on timeout or non-zero exit so deploys never silently reset autoscaled replicas to
 * `minCopies`. When `options.lockApp` is provided, acquires `/srv/apps/<app>/.swarm.lock` first (L3).
 */
export async function swarmServiceReplicas(
  remote: RemoteExec,
  stack: string,
  options?: { readonly lockApp?: string },
): Promise<Record<string, number>> {
  const body = `for _id in $(docker service ls --quiet --filter "label=com.docker.stack.namespace=$STACK"); do
  docker service inspect --format '{{.Spec.Name}} {{if .Spec.Mode.Replicated}}{{.Spec.Mode.Replicated.Replicas}}{{else}}global{{end}}' "$_id"
done`;
  const script = buildScript(
    "swarm-replicas",
    {
      STACK: stack,
      ...(options?.lockApp ? { LOCK_FILE: `${APPS_DIR}/${options.lockApp}/.swarm.lock` } : {}),
    },
    options?.lockApp
      ? `mkdir -p "$(dirname "$LOCK_FILE")"
exec 9>"$LOCK_FILE"
flock -w ${LOCK_SECONDS} 9
${body}`
      : body,
  );
  const result = await remote.run(`sh -c ${shellQuote(script)}`, { timeoutMs: INSPECT_TIMEOUT_MS });
  if (result.timedOut || result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read live Swarm replica counts for stack "${stack}" (exit code ${result.exitCode}).`,
      {
        hint: "Check SSH connectivity and Docker Swarm health on the manager before retrying.",
      },
    );
  }
  const out: Record<string, number> = {};
  const prefix = `${stack}_`;
  for (const line of result.stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 2) continue;
    const [fullName, countStr] = parts;
    if (!fullName?.startsWith(prefix) || !countStr || !/^\d+$/.test(countStr)) {
      continue;
    }
    out[fullName.slice(prefix.length)] = Number(countStr);
  }
  return out;
}

/** The last `tail` lines one task wrote, strictly read-only: not those of the service's other tasks. */
export async function swarmTaskLogs(
  remote: RemoteExec,
  task: string,
  tail: number,
): Promise<string> {
  if (!/^[a-z0-9]{25}$/.test(task) || !Number.isSafeInteger(tail) || tail <= 0) {
    throw new OpsCrewError("INTERNAL", "Not a task of a Docker Swarm OpsCrew reads.");
  }
  const result = await remote.run(`docker service logs --raw --tail ${tail} ${task} 2>&1`, {
    timeoutMs: LOGS_TIMEOUT_MS,
  });
  return result.timedOut || result.exitCode !== 0 ? "" : result.stdout.trimEnd();
}

/** One service of {@link swarmServiceEnv}; an unexpected line stops without being shown. */
function parseServiceEnv(line: string): z.output<typeof SwarmServiceEnvSchema> {
  try {
    return SwarmServiceEnvSchema.parse(JSON.parse(line));
  } catch {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew could not read the settings of the app's Docker Swarm services. Nothing was changed.",
    );
  }
}

/** What an app's stack name starts with; the app's name follows. */
const STACK_PREFIX = "opscrew-";

/** Canonical Swarm stack name for an OpsCrew app (`opscrew-<app>`). */
export function swarmStackName(app: string): string {
  const parsed = SwarmAppNameSchema.safeParse(app);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid app name "${app}" for a Swarm stack.`);
  }
  return `${STACK_PREFIX}${parsed.data}`;
}

/**
 * Full Swarm service name `<stack>_<service>` for a validated stack and service name, so no
 * unchecked text or other stack's service can reach a Docker command.
 */
export function swarmServiceName(stack: string, service: string): string {
  if (!SWARM_STACK_NAME_RE.test(stack)) {
    throw new OpsCrewError("INTERNAL", "A Swarm stack name OpsCrew does not read logs of.");
  }
  if (!SWARM_SERVICE_PART_RE.test(service)) {
    throw new OpsCrewError("INTERNAL", "A Swarm service name OpsCrew does not read logs of.");
  }
  return `${stack}_${service}`;
}

/** What `docker service logs` reads: the latest `tail` lines, after `since`, and whether it follows. */
export interface SwarmServiceLogsQuery {
  tail: number;
  /** Whole Unix seconds, or `<seconds>.<nanoseconds>`. */
  since?: string;
  follow?: boolean;
}

/**
 * `docker service logs --raw --timestamps --tail <n> [--since <unix>] [--follow] <service>` as
 * fixed, checked arguments. `--raw` omits Swarm's `service.slot.id@node | ` prefix so each line
 * carries Docker's RFC3339Nano timestamp directly across all tasks (all nodes, the finished ones
 * Swarm still keeps included).
 * @throws OpsCrewError `INTERNAL` for an unchecked service name, tail or `since`.
 */
export function swarmServiceLogsArgs(serviceName: string, query: SwarmServiceLogsQuery): string[] {
  if (!SWARM_SERVICE_FULL_RE.test(serviceName)) {
    throw new OpsCrewError("INTERNAL", "A Swarm service name OpsCrew does not read logs of.");
  }
  const { tail, since } = query;
  if (!Number.isSafeInteger(tail) || tail <= 0) {
    throw new OpsCrewError("INTERNAL", "The log tail is a positive whole number of lines.");
  }
  if (since !== undefined && !SWARM_LOG_SINCE_RE.test(since)) {
    throw new OpsCrewError("INTERNAL", "The log since is whole Unix seconds or <s>.<ns>.");
  }
  return [
    "service",
    "logs",
    "--raw",
    "--timestamps",
    "--tail",
    String(tail),
    ...(since === undefined ? [] : ["--since", since]),
    ...(query.follow === true ? ["--follow"] : []),
    serviceName,
  ];
}

/**
 * The fixed, read-only shell command line for `docker service logs` over SSH. When following,
 * wraps the follower in a background loop watching `$PPID` so a quiet follow exits within a
 * second of SSH disconnecting.
 */
export function swarmServiceLogsCommand(serviceName: string, query: SwarmServiceLogsQuery): string {
  const command = ["docker", ...swarmServiceLogsArgs(serviceName, query)].join(" ");
  if (query.follow !== true) return command;
  return `${command} & p=$!; while kill -0 $PPID 2>/dev/null && kill -0 $p 2>/dev/null; do sleep 1; done; kill $p 2>/dev/null; wait $p`;
}

/**
 * Reads the latest logs of one Swarm service (`<stack>_<service>`) on the manager over SSH
 * (strictly read-only; covers tasks across all nodes, the finished ones Swarm still keeps
 * included).
 */
export async function readSwarmServiceLogs(
  remote: RemoteExec,
  stack: string,
  service: string,
  query: Omit<SwarmServiceLogsQuery, "follow">,
): Promise<CommandResult> {
  const serviceName = swarmServiceName(stack, service);
  return remote.run(swarmServiceLogsCommand(serviceName, query), { timeoutMs: LOGS_TIMEOUT_MS });
}

/**
 * Follows new log lines of one Swarm service (`<stack>_<service>`) on the manager over SSH
 * (strictly read-only) until `signal` aborts.
 */
export async function followSwarmServiceLogs(
  remote: RemoteExec,
  stack: string,
  service: string,
  query: Omit<SwarmServiceLogsQuery, "follow">,
  options: {
    onLine: (stream: "stdout" | "stderr", line: string) => void;
    signal: AbortSignal;
  },
): Promise<CommandResult> {
  const serviceName = swarmServiceName(stack, service);
  return remote.run(swarmServiceLogsCommand(serviceName, { ...query, follow: true }), {
    timeoutMs: Number.POSITIVE_INFINITY,
    onLine: options.onLine,
    signal: options.signal,
  });
}

/** Canonical stack YAML path on the Swarm manager (`/srv/apps/<app>/swarm-stack.yaml`). */
export function swarmStackFilePath(app: string): string {
  const parsed = SwarmAppNameSchema.safeParse(app);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid app name "${app}" for a Swarm stack.`);
  }
  return `${APPS_DIR}/${parsed.data}/swarm-stack.yaml`;
}

/**
 * A stack file that goes to the Swarm before the stack's own (#619): `before`, the data services
 * with their one-time setups; `release`, the release command.
 */
const SwarmStageNameSchema = z.enum(["before", "release"]);
export type SwarmStageName = z.infer<typeof SwarmStageNameSchema>;

/** Where the stage `name` of `app`'s stack is written on the manager, beside the stack file. */
export function swarmStageFilePath(app: string, name: SwarmStageName): string {
  return swarmStackFilePath(app).replace(/\.yaml$/, `.${name}.yaml`);
}

/** Hash-bound plan for deploying or removing a Swarm stack on the user's own Swarm manager. */
export const SwarmHostPlanSchema = z.strictObject({
  schemaVersion: z.literal(SWARM_HOST_PLAN_VERSION),
  action: z.enum(["deploy", "remove"]),
  app: SwarmAppNameSchema,
  stackName: z.string().regex(SWARM_STACK_NAME_RE),
  clusterId: z.string().min(1).max(128),
  /**
   * The node the stack pins the services that keep data to (`node.id == <nodeId>`); absent only
   * when Docker did not report it, and then the plan has a finding and the stack no pin.
   */
  nodeId: z.string().min(1).max(128).optional(),
  stackFilePath: z.string().min(1).max(256),
  /** SHA-256 hex digest of the rendered Swarm YAML (`deploy` only). */
  stackFileSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /**
   * The stack files deployed before the stack's own, in this order, each without `--prune`, so that
   * what a file doesn't name stays as it runs (#619). Absent for a stack that needs none.
   */
  stages: z
    .array(
      z.strictObject({
        name: SwarmStageNameSchema,
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .min(1)
    .max(2)
    .optional(),
  /** The settings files written beside the stack file (`configs/<key>`), by SHA-256. */
  configFiles: z
    .array(
      z.strictObject({
        path: z.string().regex(CONFIG_PATH_RE),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .max(32),
  /** Sorted names of every variable the stack interpolates (never values). */
  envKeys: z.array(z.string().regex(ENV_KEY_RE)).max(256),
  /**
   * Sorted names the stack gives bare (`KEY: null`), which take their value from the deploy's
   * environment when it has one: a rotation's previous values (`APP_PREVIOUS_KEYS`).
   */
  optionalEnvKeys: z.array(z.string().regex(ENV_KEY_RE)).max(16),
  /** Whether the stack already existed on the Swarm at plan time. */
  replacingExisting: z.boolean(),
  findings: z.array(SwarmFindingSchema),
});
export type SwarmHostPlan = z.infer<typeof SwarmHostPlanSchema>;

/** SHA-256 hash of a {@link SwarmHostPlan} (canonical JSON). */
export function swarmPlanHash(plan: SwarmHostPlan): string {
  return sha256Hex(canonicalJson(SwarmHostPlanSchema.parse(plan)));
}

/** A settings file of the stack, written beside the stack file at `path` (`configs/<key>`). */
export interface SwarmConfigFile {
  path: string;
  content: string;
}

export interface PlanSwarmDeployInput {
  app: string;
  /** Rendered Swarm v3.8 YAML (contains no secrets); its `${VARS}` become the plan's env keys. */
  stackContent: string;
  /** The stack files that go before the stack's own, in order (contain no secrets either). */
  stages?: readonly { name: SwarmStageName; content: string }[];
  /** The settings files the stack reads (`file: ./configs/<key>`). */
  configFiles?: readonly SwarmConfigFile[];
  /** Host/ingress ports this stack publishes (plain port numbers or `{ port, protocol }` pairs), checked for conflicts. */
  ports?: readonly (number | SwarmPublishedPort)[];
  /** Whether OpsCrew already recorded owning this Swarm stack on this cluster. */
  ownedByOpsCrew?: boolean;
  /** True for `app.single: true`: refuse when a Compose copy of `app` runs in `/srv/apps/<app>` (or can't be checked). */
  singleWeb?: boolean;
}

/**
 * For `app.single` (#623), checks whether a standalone Docker Compose copy of `app` is still
 * running in `/srv/apps/<app>` (or whether Docker could not check). Kept in a function of its own
 * so callers can gate it on `app.single` and on whether an image is being deployed (#619).
 */
export function composeAppRunningFinding(
  facts: Pick<SwarmHostFacts, "composeAppDirs" | "composeCheckFailed">,
  app: string,
): SwarmFinding | undefined {
  const appDir = `${APPS_DIR}/${app}`;
  const stackName = swarmStackName(app);
  const volumeNote = `Swarm uses different volume names (\`${stackName}_…\`) than Compose (\`${app}_…\`), so the new Swarm stack starts empty; copy the data from your Compose volumes first if you want to keep it.`;
  if (facts.composeCheckFailed === true) {
    return {
      code: "compose-app-check-failed",
      message: `OpsCrew could not check whether a standalone Docker Compose copy of "${app}" is running in ${appDir}, so it stopped to keep two copies of an app.single web process from running at once.`,
      hint: `Check \`docker ps\` on the server and, if a Compose copy is running in ${appDir}, stop it with \`docker compose down\` in ${appDir} (without \`-v\`, so your Compose volumes stay), then run the command again. ${volumeNote}`,
    };
  }
  if (facts.composeAppDirs?.includes(appDir)) {
    return {
      code: "compose-app-running",
      message: `A standalone Docker Compose copy of "${app}" is still running in ${appDir}, so deploying it as a Docker Swarm stack would run two copies of an app.single web process at once.`,
      hint: `Run \`docker compose down\` in ${appDir} (without \`-v\`, so your Compose volumes stay), then run the command again. ${volumeNote}`,
    };
  }
  return undefined;
}

/**
 * Every variable `stack` interpolates (`${VAR}`, `${VAR:-…}`, `$VAR`; `$$` is an escape), sorted:
 * what its deploy must be given, so none becomes an empty string.
 */
function stackVariables(stack: string): string[] {
  const found = new Set<string>();
  for (const match of stack
    .replaceAll("$$", "")
    .matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:[:?+-][^}]*)?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = match[1] ?? match[2];
    if (name !== undefined) found.add(name);
  }
  return [...found].sort();
}

/**
 * The names `stack` gives bare (`KEY: null`, as OpsCrew renders a rotation's previous values) and
 * does not interpolate, sorted: `docker stack deploy` takes their values from its environment when
 * it has them, and leaves them unset otherwise.
 */
function bareVariables(stack: string, interpolated: readonly string[]): string[] {
  const found = new Set<string>();
  for (const match of stack.matchAll(/^\s+([A-Za-z_][A-Za-z0-9_]*): null$/gm)) {
    const name = match[1];
    if (name !== undefined && !interpolated.includes(name)) found.add(name);
  }
  return [...found].sort();
}

/**
 * Refuses variable names that would change how the deploy runs rather than what the stack gets
 * ({@link HIJACKING_NAMES}, `DOCKER_*`, `LD_*`).
 */
function checkEnvNames(keys: readonly string[]): void {
  const refused = keys.filter((key) => {
    const upper = key.toUpperCase();
    return HIJACKING_NAMES.has(upper) || HIJACKING_PREFIXES.some((p) => upper.startsWith(p));
  });
  if (refused.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The Swarm stack uses ${refused.length === 1 ? "the variable" : "the variables"} ${refused.join(", ")}, which the deploy's shell or the Docker CLI would read as ${refused.length === 1 ? "its" : "their"} own setting, so OpsCrew refuses to set ${refused.length === 1 ? "it" : "them"} on the Swarm manager.`,
      {
        hint: `Rename ${refused.join(", ")} in the app and in its plan, then run the command again.`,
      },
    );
  }
}

/** Builds a hash-bound Swarm deploy plan from read-only {@link SwarmHostFacts}. */
export function planSwarmDeploy(facts: SwarmHostFacts, input: PlanSwarmDeployInput): SwarmHostPlan {
  const stackName = swarmStackName(input.app);
  const stackFilePath = swarmStackFilePath(input.app);
  const files = [...(input.stages ?? []).map(({ content }) => content), input.stackContent];
  if (
    files.some(
      (content) =>
        content.trim() === "" ||
        content.includes("\0") ||
        Buffer.byteLength(content, "utf8") > MAX_STACK_BYTES,
    )
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Swarm stack content must be non-empty UTF-8 text of at most 64 KiB without NUL bytes.",
      { hint: "Render the stack again with OpsCrew, then plan again." },
    );
  }
  const all = files.join("\n");
  const envKeys = stackVariables(all);
  const optionalEnvKeys = bareVariables(all, envKeys);
  checkEnvNames([...envKeys, ...optionalEnvKeys]);
  const configFiles = (input.configFiles ?? []).map((file) => {
    if (!CONFIG_PATH_RE.test(file.path)) {
      throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm settings file path "${file.path}".`, {
        hint: "Name each settings file configs/<name>, as OpsCrew renders the stack, then plan again.",
      });
    }
    return { path: file.path, sha256: sha256Hex(file.content) };
  });
  // Every pin must be the inspected node's id; without one, no pin is.
  const elsewhere = [...all.matchAll(/node\.id\s*==\s*([A-Za-z0-9]+)/g)]
    .map((match) => match[1])
    .filter((id) => id !== facts.nodeId);
  if (elsewhere.length > 0) {
    const nodes = [...new Set(elsewhere)].join(", ");
    throw new OpsCrewError(
      "INVALID_INPUT",
      facts.nodeId === undefined
        ? `The Swarm stack keeps data on the node ${nodes}, and Docker did not report the node id of the manager OpsCrew inspected, so OpsCrew cannot check that it is this one.`
        : `The Swarm stack keeps data on the node ${nodes}, not on the manager OpsCrew inspected (${facts.nodeId}).`,
      { hint: "Render the stack with the inspected manager's node id, then plan again." },
    );
  }

  const findings: SwarmFinding[] = [...facts.findings];
  const composeFinding =
    input.singleWeb === true ? composeAppRunningFinding(facts, input.app) : undefined;
  if (composeFinding !== undefined) findings.push(composeFinding);
  const existing = facts.stacks.find((s) => s.name === stackName);
  if (existing !== undefined && input.ownedByOpsCrew !== true) {
    findings.push({
      code: "stack-name-taken",
      message: `Docker Swarm already has a stack named "${stackName}" (${existing.services} services) that OpsCrew did not create.`,
      hint: `OpsCrew never overwrites a Swarm stack it did not create. Choose another app name or remove "${stackName}" yourself.`,
    });
  }

  if (input.ports !== undefined && input.ports.length > 0) {
    const takenLabels = new Set<string>();
    const owners = new Set<string>();
    for (const svc of facts.services) {
      if (svc.stack === stackName) continue;
      const specs: readonly { port: number; protocol?: "tcp" | "udp" }[] =
        svc.publishedPortSpecs ?? svc.publishedPorts.map((port) => ({ port }));
      for (const wanted of input.ports) {
        if (typeof wanted === "number") {
          if (specs.some((entry) => entry.port === wanted)) {
            takenLabels.add(String(wanted));
            owners.add(svc.stack ?? svc.name);
          }
        } else if (
          specs.some(
            (entry) =>
              entry.port === wanted.port &&
              (entry.protocol === undefined || entry.protocol === wanted.protocol),
          )
        ) {
          takenLabels.add(`${wanted.port}/${wanted.protocol}`);
          owners.add(svc.stack ?? svc.name);
        }
      }
    }
    if (takenLabels.size > 0) {
      const sorted = [...takenLabels].sort((a, b) => {
        const [ap = "0", aproto = ""] = a.split("/");
        const [bp = "0", bproto = ""] = b.split("/");
        return Number(ap) - Number(bp) || aproto.localeCompare(bproto);
      });
      const hasCustomPort = sorted.some((label) => {
        const port = Number(label.split("/")[0]);
        return port !== 80 && port !== 443;
      });
      findings.push({
        code: "ports-taken",
        message: `Port${sorted.length === 1 ? "" : "s"} ${sorted.join(", ")} ${sorted.length === 1 ? "is" : "are"} already published by ${[...owners].sort().join(", ")}.`,
        hint: hasCustomPort
          ? "Free the conflicting ports, or change the port numbers in app.publicPorts / companions[].publicPorts, then run the command again."
          : "Free the ports, use a reverse proxy port, or serve the app behind a Cloudflare Tunnel.",
      });
    }
  }

  return SwarmHostPlanSchema.parse({
    schemaVersion: SWARM_HOST_PLAN_VERSION,
    action: "deploy",
    app: input.app,
    stackName,
    clusterId: facts.clusterId ?? "unavailable",
    ...(facts.nodeId !== undefined && { nodeId: facts.nodeId }),
    stackFilePath,
    stackFileSha256: sha256Hex(input.stackContent),
    ...(input.stages === undefined || input.stages.length === 0
      ? {}
      : {
          stages: input.stages.map(({ name, content }) => ({ name, sha256: sha256Hex(content) })),
        }),
    configFiles: configFiles.sort((a, b) => a.path.localeCompare(b.path)),
    envKeys,
    optionalEnvKeys,
    replacingExisting: existing !== undefined,
    findings,
  });
}

/** Builds a hash-bound Swarm stack removal plan (destroy-grade). */
export function planSwarmRemove(
  facts: SwarmHostFacts,
  input: { app: string; ownedByOpsCrew: boolean },
): SwarmHostPlan {
  const stackName = swarmStackName(input.app);
  const stackFilePath = swarmStackFilePath(input.app);
  const findings: SwarmFinding[] = [...facts.findings];
  const existing = facts.stacks.find((s) => s.name === stackName);
  if (existing === undefined) {
    findings.push({
      code: "stack-not-found",
      message: `Docker Swarm has no stack named "${stackName}" to remove.`,
      hint: "Run `docker stack ls` on the Swarm manager to inspect running stacks.",
    });
  } else if (!input.ownedByOpsCrew) {
    findings.push({
      code: "stack-name-taken",
      message: `Swarm stack "${stackName}" is not recorded as owned by OpsCrew, so OpsCrew refuses to remove it.`,
      hint: `Remove "${stackName}" manually with \`docker stack rm ${stackName}\` if you created it yourself.`,
    });
  }

  return SwarmHostPlanSchema.parse({
    schemaVersion: SWARM_HOST_PLAN_VERSION,
    action: "remove",
    app: input.app,
    stackName,
    clusterId: facts.clusterId ?? "unavailable",
    stackFilePath,
    configFiles: [],
    envKeys: [],
    optionalEnvKeys: [],
    replacingExisting: existing !== undefined,
    findings,
  });
}

/** A deploy's place among those of the same app, which all start from the Swarm itself (#619). */
export interface SwarmTurn {
  /** This deploy's run: one more than the highest on the Swarm when it was planned. */
  run: number;
  /** Whether it has changed the stack already, so that its own run is the highest there. */
  started: boolean;
  /** The command that runs the deploy again, for a refusal's hint. */
  again: string;
  /** The rotation that holds the app, for its own changes of the stack ({@link SwarmHold}). */
  holder?: string;
  /** {@link lastSwarmRotation} from before its values were read; without it, none had ended. */
  rotated?: string;
}

export interface ApplySwarmDeployOptions {
  approvedHash: string;
  /**
   * Refuses, on the manager and before each change, once another deploy of the app took over. A
   * plan with `stages` needs it: two deploys at once would take each other's release command for
   * their own.
   */
  turn?: SwarmTurn;
  /** The stage of `plan.stages` to deploy, which `stackContent` is then; the stack itself without. */
  stage?: SwarmStageName;
  /** Must match `plan.stackFileSha256`, or its stage's SHA-256. */
  stackContent: string;
  /** Exactly the files of `plan.configFiles`, each with its SHA-256. */
  configFiles?: readonly SwarmConfigFile[];
  /**
   * A value for each of `plan.envKeys`, and for those of `plan.optionalEnvKeys` that have one
   * (streamed over stdin only, never written to disk or argv); no other.
   */
  env: Readonly<Record<string, string>>;
}

export interface ApplySwarmRemoveOptions {
  approvedHash: string;
  allowDestroy: boolean;
  /** Must equal `plan.stackName` exactly. */
  confirmStackName: string;
}

/**
 * Encodes `env` pairs as `KEY\tBASE64(VALUE)\n` lines for stdin-only secret injection into POSIX `sh`.
 * Never writes secrets to disk or CLI arguments.
 */
function encodeEnvStdin(
  env: Readonly<Record<string, string>>,
  plan: Pick<SwarmHostPlan, "envKeys" | "optionalEnvKeys">,
): string {
  const missing = plan.envKeys.filter((k) => typeof env[k] !== "string");
  if (missing.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Missing environment values required by the approved Swarm plan: ${missing.join(", ")}.`,
      { hint: "Give every variable the plan names a value, then apply it again." },
    );
  }
  const named = [...plan.envKeys, ...plan.optionalEnvKeys];
  const extra = Object.keys(env).filter((k) => !named.includes(k));
  if (extra.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Environment keys not in the approved Swarm plan: ${extra.join(", ")}.`,
      {
        hint: "Leave out the variables the plan does not name, or make and approve a fresh plan for a stack that uses them.",
      },
    );
  }
  const lines: string[] = [];
  for (const key of named.filter((k) => typeof env[k] === "string").sort()) {
    const value = env[key] as string;
    if (value.includes("\0") || Buffer.byteLength(value, "utf8") > MAX_ENV_VALUE_BYTES) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Value of ${key} must be at most 64 KiB without NUL bytes.`,
        { hint: `Shorten the value of ${key} or remove its NUL bytes, then apply the plan again.` },
      );
    }
    lines.push(`${key}\t${Buffer.from(value, "utf8").toString("base64")}`);
  }
  return `${[...lines, VALUES_END].join("\n")}\n`;
}

/** Writes stdin to `FILE` atomically (mode 0640), once the guards passed. */
const writeFile = (turn: string) => `${SWARM_GUARD}
mkdir -p "$(dirname "$FILE")"
${turn}
TMP_FILE="$FILE.tmp.$$"
trap 'rm -f "$TMP_FILE"' EXIT
cat > "$TMP_FILE"
chmod 0640 "$TMP_FILE"
mv "$TMP_FILE" "$FILE"
trap - EXIT
`;

/** The refusal of a deploy once another one, or a rotation, of the same app changed its stack. */
export function swarmOvertaken(again: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "Another deploy of this app to your Docker Swarm started, or a rotation of its credentials ended, meanwhile, so OpsCrew stopped this one before its new version.",
    { hint: `Let the other one finish, then run \`${again}\` again.` },
  );
}

/** The folder of the app whose stack is `stackName`, on the manager. */
const appFolder = (stackName: string) => `${APPS_DIR}/${stackName.slice(STACK_PREFIX.length)}`;

/** What to do after a rotation whose computer is gone, in OpsCrew's guide. */
const ROTATION_GUIDE =
  "https://docs.opscrew.dev/docker-swarm/#when-the-computer-that-began-it-is-gone";

/** Where the hold of the app whose stack is `stackName` lies on the manager. */
const holdFile = (stackName: string) => `${appFolder(stackName)}/${HOLD_FILE}`;

/** Where the last rotation of that app that ended is written down, beside the hold. */
const rotatedFile = (stackName: string) => `${appFolder(stackName)}/.snapshots/.rotated`;

/** What {@link TURN_GUARD} gets of `turn`. */
const turnParams = (stackName: string, turn: SwarmTurn) => ({
  STACK_NAME: stackName,
  LAST_RUN: turn.started ? turn.run : turn.run - 1,
  STARTED: turn.started,
  HOLD_FILE: holdFile(stackName),
  HOLDER: turn.holder ?? "",
  ROTATED_FILE: rotatedFile(stackName),
  ROTATED: turn.rotated ?? "",
});

/** Throws the refusal {@link TURN_GUARD} ended with, if it did. */
function checkTurn(result: CommandResult, stackName: string, turn: SwarmTurn | undefined): void {
  if (turn === undefined || result.timedOut === true) return;
  if (result.exitCode === HELD) {
    const partialMatch = /^__OPSCREW_PARTIAL_RESTORE__=(.*)$/m.exec(result.stderr);
    const heldByMatch = /^__OPSCREW_HELD_BY__=(.*)$/m.exec(result.stderr);
    const heldBy = heldByMatch?.[1]?.trim() ?? "";
    if (partialMatch !== null) {
      const vols = (partialMatch[1] ?? "").trim();
      const volNote = vols === "" ? "" : ` (${vols})`;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A previous Swarm snapshot restore of this app stopped after modifying a volume${volNote}, so its services are kept scaled to 0 and OpsCrew stopped before changing the stack.`,
        {
          hint: `Run \`opscrew restore <id>\` with a known-good snapshot to finish restoring the volume${vols.includes(",") ? "s" : ""} and bring the services back up, then run \`${turn.again}\` again.`,
        },
      );
    }
    if (heldBy.startsWith("opscrew-swarm-scale-") || heldBy.startsWith("scheduled-snapshot")) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "A Docker Swarm snapshot or restore is currently holding this app's stack on your Docker Swarm, so OpsCrew stopped before its next change.",
        {
          hint: `Wait for the snapshot or restore to finish (or re-run \`opscrew snapshot\` or \`opscrew restore <id>\` if an earlier run stopped unexpectedly), then run \`${turn.again}\` again.`,
        },
      );
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Another credential rotation of this app is unfinished and holds its stack on your Docker Swarm, so OpsCrew stopped before its next change.",
      {
        hint: `Finish that rotation with \`opscrew rotate <name>\` on the computer that began it, or put the old values back with --undo. Then run \`${turn.again}\` again. If that computer is gone, look on the manager whether the app runs (\`docker stack ps ${stackName}\`) and delete ${holdFile(stackName)} there. A service that the app can't log in to any more must then be rotated again: ${ROTATION_GUIDE}`,
      },
    );
  }
  if (result.exitCode === ANOTHER_DEPLOY) {
    throw turn.holder === undefined
      ? swarmOvertaken(turn.again)
      : new OpsCrewError(
          "PHASE_PRECONDITION",
          "The app's stack on your Docker Swarm changed meanwhile, so OpsCrew did not go on with the rotation.",
          { hint: `Run \`${turn.again}\` again: it goes on from what runs there now.` },
        );
  }
  if (result.exitCode === LOCKED) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Another deploy of this app has been changing its stack on your Docker Swarm for over ${LOCK_SECONDS} seconds, so OpsCrew stopped this one before its next change.`,
      {
        hint: `Let the other one finish, then run \`${turn.again}\` again. If none is running, look on the manager whether Docker still answers (\`docker service ls\`).`,
      },
    );
  }
  if (result.exitCode !== RELEASE_RUNS) return;
  const service = `${stackName}_release`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "The release command of another deploy of this app still runs on your Docker Swarm, and a new deploy would stop it halfway. OpsCrew changed nothing there.",
    {
      hint: `Wait until it has ended (\`docker service ps ${service}\` on the manager shows it), then run \`${turn.again}\` again. If it hangs, stop it on the manager first: \`docker service scale ${service}=0\`.`,
    },
  );
}

/**
 * Refuses, strictly read-only, when it isn't `turn`'s to change the stack `stackName`: for right
 * after an approval, which may have waited long. {@link applySwarmPlan} looks again itself.
 */
export async function requireSwarmTurn(
  remote: RemoteExec,
  stackName: string,
  turn: SwarmTurn,
): Promise<void> {
  const script = buildScript("swarm-turn", turnParams(stackName, turn), TURN_GUARD);
  const result = await remote.run(`sh -c ${shellQuote(script)}`, { timeoutMs: INSPECT_TIMEOUT_MS });
  checkTurn(result, stackName, turn);
  if (result.timedOut || result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to look for other deploys of the app on your Docker Swarm (${result.timedOut ? "timed out" : `exit code ${result.exitCode}`}). Nothing was changed.`,
      { hint: `Check the SSH connection to the Swarm manager, then run \`${turn.again}\` again.` },
    );
  }
}

/** Runs one script that changes the Swarm; the guards' refusals and failures become errors. */
async function runChange(
  remote: RemoteExec,
  plan: Pick<SwarmHostPlan, "clusterId" | "stackName">,
  script: string,
  input: string,
  what: string,
  turn?: SwarmTurn,
): Promise<void> {
  const result = await remote.run(`sh -c ${shellQuote(script)}`, {
    input,
    timeoutMs: DEPLOY_TIMEOUT_MS,
  });
  if (!result.timedOut && result.exitCode === NOT_THE_PLANS_SWARM) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This server is no longer an active manager of the Docker Swarm ${plan.clusterId} the plan was approved for, so OpsCrew did not ${what}.`,
      {
        hint: "Connect OpsCrew to a manager of that Swarm, or make and approve a fresh plan for this one.",
      },
    );
  }
  checkTurn(result, plan.stackName, turn);
  if (result.timedOut || result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to ${what} (${result.timedOut ? "timed out" : `exit code ${result.exitCode}`}).`,
      { hint: `Check \`docker stack ps ${plan.stackName}\` on the Swarm manager for task errors.` },
    );
  }
}

/** A credential rotation's hold of an app on the user's own Swarm (#631). */
export interface SwarmHold {
  /** The Swarm the rotation was approved for. */
  clusterId: string;
  stackName: string;
  /** What the hold says: `rotation <hash>`. */
  holder: string;
}

/**
 * Holds the app for the rotation `hold` names, so that no other deploy changes its stack until
 * {@link releaseSwarmApp}; one that holds it already keeps it. Under the lock the deploys take, and
 * only while it is `turn`'s and the manager's `files` (SHA-256 by path) are as they were read.
 * @throws OpsCrewError `PHASE_PRECONDITION` when another rotation holds the app, a deploy changed
 * the stack since, or its release command still runs. Nothing was changed then.
 */
export async function holdSwarmApp(
  remote: RemoteExec,
  hold: SwarmHold,
  turn: Pick<SwarmTurn, "run" | "again" | "rotated">,
  files: ReadonlyMap<string, string>,
): Promise<void> {
  const { clusterId, stackName, holder } = hold;
  const mine: SwarmTurn = { ...turn, started: false, holder };
  const script = buildScript(
    "swarm-hold",
    {
      CLUSTER_ID: clusterId,
      ...turnParams(stackName, mine),
      LOCK_FILE: `${appFolder(stackName)}/${LOCK_NAME}`,
      FILES: [...files].map(([path, sha256]) => `${sha256} ${path}`).join(" "),
    },
    `${SWARM_GUARD}${TURN_LOCK}${TURN_GUARD}${SAME_FILES}
mkdir -p "$(dirname "$HOLD_FILE")"
printf '%s\\n' "$HOLDER" > "$HOLD_FILE.tmp.$$"
mv "$HOLD_FILE.tmp.$$" "$HOLD_FILE"
`,
  );
  await runChange(remote, hold, script, "", "hold the app's deploys for the rotation", mine);
}

/**
 * Ends the hold of the rotation `hold` names, and writes down that it ended and when
 * ({@link lastSwarmRotation}); another one's stays.
 */
export async function releaseSwarmApp(remote: RemoteExec, hold: SwarmHold): Promise<void> {
  const { clusterId, stackName, holder } = hold;
  const script = buildScript(
    "swarm-unhold",
    {
      CLUSTER_ID: clusterId,
      HOLD_FILE: holdFile(stackName),
      HOLDER: holder,
      ROTATED_FILE: rotatedFile(stackName),
    },
    `${SWARM_GUARD}
if [ -e "$HOLD_FILE" ] && [ "$(cat "$HOLD_FILE")" = "$HOLDER" ]; then
  printf '%s %s\\n' "$HOLDER" "$(date +%s)" > "$ROTATED_FILE.tmp.$$"
  mv "$ROTATED_FILE.tmp.$$" "$ROTATED_FILE"
  rm -f "$HOLD_FILE"
fi
`,
  );
  await runChange(remote, hold, script, "", "end the rotation's hold of the app's deploys");
}

/**
 * The last credential rotation of the app that ended, on any computer (its holder and when), as the
 * manager has it; empty when none did. Strictly read-only. A deploy reads it before the values it
 * sends ({@link SwarmTurn.rotated}).
 */
export async function lastSwarmRotation(remote: RemoteExec, stackName: string): Promise<string> {
  const script = buildScript(
    "swarm-rotated",
    { ROTATED_FILE: rotatedFile(stackName) },
    '[ ! -e "$ROTATED_FILE" ] || cat "$ROTATED_FILE"',
  );
  const result = await remote.run(`sh -c ${shellQuote(script)}`, { timeoutMs: INSPECT_TIMEOUT_MS });
  if (result.timedOut || result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew could not read on the Swarm manager when the app's credentials were last rotated. Nothing was changed.",
      {
        hint: "Check the SSH connection to the Swarm manager and that its login can read the file.",
      },
    );
  }
  return result.stdout.trim();
}

/** The SHA-256 of each of the app's stack files `paths` on the manager, without those it lacks. */
export async function swarmFileDigests(
  remote: RemoteExec,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const script = buildScript(
    "swarm-files",
    { FILES: paths.join(" ") },
    `
for _file in $FILES; do
  [ -e "$_file" ] || continue
  _sum="$(sha256sum < "$_file")"
  printf '%s %s\\n' "\${_sum%% *}" "$_file"
done
`,
  );
  const result = await remote.run(`sh -c ${shellQuote(script)}`, { timeoutMs: INSPECT_TIMEOUT_MS });
  if (result.timedOut || result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew could not read the app's stack files on the Swarm manager. Nothing was changed.",
      { hint: "Check the SSH connection to the Swarm manager and that its login can read them." },
    );
  }
  return new Map(
    [...result.stdout.matchAll(/^([0-9a-f]{64}) (\S+)$/gm)].map((match) => [
      match[2] as string,
      match[1] as string,
    ]),
  );
}

/** A service of a stack whose container stays on one node: `service` is its name in the stack. */
export interface SwarmPinnedService {
  stackName: string;
  service: string;
  /** The node its data is on, the one OpsCrew is connected to. */
  nodeId: string;
}

/** What {@link FIND_CONTAINER} gets of `pinned`. */
const containerParams = ({ stackName, service, nodeId }: SwarmPinnedService) => ({
  STACK_NAME: stackName,
  SERVICE: swarmServiceName(stackName, service),
  NODE_ID: nodeId,
});

/**
 * Finds the service's running container by the labels Swarm gives it, as `_id` (empty when none
 * runs): every start of a task makes another container.
 */
const FIND_CONTAINER = `
_ids="$(docker ps --quiet --no-trunc --filter status=running --filter "label=com.docker.stack.namespace=$STACK_NAME" --filter "label=com.docker.swarm.service.name=$SERVICE" --filter "label=com.docker.swarm.node.id=$NODE_ID")"
_id="$(printf '%s\\n' "$_ids" | head -n 1)"
`;

/** `docker inspect` of a container's command and entrypoint, never of its environment. */
const ContainerStartSchema = z.tuple([
  z.array(z.string()).nullable(),
  z.array(z.string()).nullable(),
]);

/**
 * The command and entrypoint the running container of `pinned` started with, strictly read-only;
 * `undefined` when none runs.
 */
export async function swarmServiceStart(
  remote: RemoteExec,
  pinned: SwarmPinnedService,
): Promise<{ command?: string[]; entrypoint?: string[] } | undefined> {
  const script = buildScript(
    "swarm-start-command",
    containerParams(pinned),
    `${FIND_CONTAINER}
[ -n "$_id" ] || exit 0
docker inspect --format '[{{json .Config.Cmd}},{{json .Config.Entrypoint}}]' "$_id"
`,
  );
  const result = await remote.run(`sh -c ${shellQuote(script)}`, { timeoutMs: INSPECT_TIMEOUT_MS });
  try {
    if (result.timedOut || result.exitCode !== 0) throw new Error("not read");
    if (result.stdout.trim() === "") return undefined;
    const [command, entrypoint] = ContainerStartSchema.parse(JSON.parse(result.stdout));
    return {
      ...(command === null ? {} : { command }),
      ...(entrypoint === null ? {} : { entrypoint }),
    };
  } catch {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not read how ${pinned.service} started on your Docker Swarm. Nothing was changed.`,
      { hint: "Check SSH connectivity and that the login can run `docker ps`." },
    );
  }
}

/**
 * Runs a command of the rotation `hold` names in the running container of `pinned`, only while its
 * hold is in place, and answers its exit code; `undefined` when no container runs. The values
 * reach it as `OPSCREW_OLD` and `OPSCREW_NEW` of its environment: over stdin to the manager, never
 * on a command line. Its output is dropped there, since it can quote one.
 */
export async function swarmServiceExec(
  remote: RemoteExec,
  hold: SwarmHold,
  pinned: SwarmPinnedService,
  command: readonly string[],
  values: { old: string; new: string },
): Promise<number | undefined> {
  const script = buildScript(
    "swarm-exec",
    {
      CLUSTER_ID: hold.clusterId,
      HOLD_FILE: holdFile(hold.stackName),
      HOLDER: hold.holder,
      ...containerParams(pinned),
    },
    `${SWARM_GUARD}
[ "$(cat "$HOLD_FILE")" = "$HOLDER" ] || exit ${HELD}
IFS= read -r _old
IFS= read -r _new
IFS= read -r _end
[ "$_end" = "${VALUES_END}" ] || exit 1
${FIND_CONTAINER}
if [ -z "$_id" ]; then echo none; exit 0; fi
OPSCREW_OLD="$(printf '%s' "$_old" | base64 -d)"
OPSCREW_NEW="$(printf '%s' "$_new" | base64 -d)"
export OPSCREW_OLD OPSCREW_NEW
_code=0
docker exec -e OPSCREW_OLD -e OPSCREW_NEW "$_id" ${command.map(shellQuote).join(" ")} < /dev/null > /dev/null 2>&1 || _code=$?
echo "exit $_code"
`,
  );
  const encoded = [values.old, values.new].map((v) => Buffer.from(v, "utf8").toString("base64"));
  const result = await remote.run(`sh -c ${shellQuote(script)}`, {
    input: `${[...encoded, VALUES_END].join("\n")}\n`,
    timeoutMs: EXEC_TIMEOUT_MS,
  });
  const said = result.stdout.trim();
  if (!result.timedOut && result.exitCode === 0) {
    if (said === "none") return undefined;
    const code = /^exit (\d+)$/.exec(said)?.[1];
    if (code !== undefined) return Number(code);
  }
  throw new OpsCrewError(
    "COMMAND_FAILED",
    result.exitCode === HELD && !result.timedOut
      ? "The rotation's hold of the app on your Docker Swarm is gone, so OpsCrew changed nothing in its services."
      : `OpsCrew could not run a command in ${pinned.service} on your Docker Swarm (${result.timedOut ? "timed out" : `exit code ${result.exitCode}`}).`,
    { hint: "Check that this server is still a manager of the Swarm and answers over SSH." },
  );
}

/**
 * Writes down in `file`, relative to the app's folder on the manager, which `generation` of its values
 * `service` logs in with now, so that a copy of its files says so: `<service> <generation>`, one a
 * line. Only while the rotation `hold` names holds the app.
 */
export async function recordSwarmGeneration(
  remote: RemoteExec,
  hold: SwarmHold,
  o: { file: string; service: string; generation: number },
): Promise<void> {
  const script = buildScript(
    "swarm-generation",
    {
      CLUSTER_ID: hold.clusterId,
      HOLD_FILE: holdFile(hold.stackName),
      HOLDER: hold.holder,
      GENERATIONS: `${appFolder(hold.stackName)}/${o.file}`,
      SERVICE: o.service,
      GENERATION: String(o.generation),
    },
    `${SWARM_GUARD}
[ "$(cat "$HOLD_FILE")" = "$HOLDER" ] || exit ${HELD}
umask 077
{ grep -v "^$SERVICE " "$GENERATIONS" 2> /dev/null || true; printf '%s %s\\n' "$SERVICE" "$GENERATION"; } > "$GENERATIONS.tmp.$$"
mv "$GENERATIONS.tmp.$$" "$GENERATIONS"
`,
  );
  await runChange(remote, hold, script, "", `record that ${o.service} was rotated`);
}

/**
 * Applies an approved {@link SwarmHostPlan} on the Swarm manager over SSH.
 * Enforces SHA-256 `approvedHash`, blocks on any finding, verifies the stack YAML's and settings
 * files' digests and the exact env keys before any change, stops unless the server is still an
 * active manager of the plan's Swarm, streams secrets exclusively over stdin, and requires
 * `allowDestroy` + typed stack name for removals.
 */
export async function applySwarmPlan(
  remote: RemoteExec,
  plan: SwarmHostPlan,
  options: ApplySwarmDeployOptions | ApplySwarmRemoveOptions,
): Promise<{ action: "deploy" | "remove"; stackName: string }> {
  const valid = SwarmHostPlanSchema.parse(plan);
  if (
    !isPlanHash(options.approvedHash) ||
    options.approvedHash.toLowerCase() !== swarmPlanHash(valid)
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "This Swarm plan is not the one that was approved, so OpsCrew changes nothing on the Swarm.",
      { hint: "Generate a fresh Swarm plan and approve it by its SHA-256 hash." },
    );
  }
  if (valid.findings.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew cannot change the Swarm yet: ${valid.findings.map((f) => f.message).join(" ")}`,
      { hint: valid.findings.map((f) => f.hint).join(" ") },
    );
  }
  const guard = { CLUSTER_ID: valid.clusterId };

  if (valid.action === "remove") {
    const removeOpts = options as ApplySwarmRemoveOptions;
    if (removeOpts.allowDestroy !== true || removeOpts.confirmStackName !== valid.stackName) {
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `Removing Swarm stack "${valid.stackName}" requires allowDestroy and typing "${valid.stackName}".`,
        { hint: `Confirm by typing ${valid.stackName} explicitly.` },
      );
    }
    const removeScript = buildScript(
      "swarm-remove",
      {
        ...guard,
        STACK_NAME: valid.stackName,
        STACK_FILE: valid.stackFilePath,
        BEFORE_FILE: swarmStageFilePath(valid.app, "before"),
        RELEASE_FILE: swarmStageFilePath(valid.app, "release"),
        LOCK_FILE: `${APPS_DIR}/${valid.app}/${LOCK_NAME}`,
        HOLD_FILE: holdFile(valid.stackName),
        SCALE_FILE: swarmScaleRecordPath(valid.app),
        ROTATED_FILE: rotatedFile(valid.stackName),
        CONFIGS_DIR: `${APPS_DIR}/${valid.app}/configs`,
      },
      `${SWARM_GUARD}
docker stack rm "$STACK_NAME"
rm -f "$STACK_FILE" "$BEFORE_FILE" "$RELEASE_FILE" "$LOCK_FILE" "$ROTATED_FILE"
rm -f "$HOLD_FILE" "$HOLD_FILE-alive" "$SCALE_FILE"
rm -rf "$CONFIGS_DIR"
`,
    );
    await runChange(remote, valid, removeScript, "", `remove Swarm stack "${valid.stackName}"`);
    return { action: "remove", stackName: valid.stackName };
  }

  const deployOpts = options as ApplySwarmDeployOptions;
  const files = new Map((deployOpts.configFiles ?? []).map((file) => [file.path, file.content]));
  const { stage } = deployOpts;
  const digest =
    stage === undefined
      ? valid.stackFileSha256
      : valid.stages?.find(({ name }) => name === stage)?.sha256;
  if (
    digest === undefined ||
    sha256Hex(deployOpts.stackContent) !== digest ||
    files.size !== valid.configFiles.length ||
    valid.configFiles.some((file) => {
      const content = files.get(file.path);
      return content === undefined || sha256Hex(content) !== file.sha256;
    })
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The Swarm stack YAML or its settings files no longer match the SHA-256 digests in the approved plan.",
      { hint: "Create and approve a fresh Swarm plan for the updated stack file." },
    );
  }
  checkEnvNames([...valid.envKeys, ...valid.optionalEnvKeys]);
  const envStdin = encodeEnvStdin(deployOpts.env, valid);

  // 1. Write the non-secret stack YAML and its settings files atomically (mode 0640), each only
  // while it is this deploy's turn.
  const appDir = `${APPS_DIR}/${valid.app}`;
  const stackFile =
    stage === undefined ? valid.stackFilePath : swarmStageFilePath(valid.app, stage);
  const { turn } = deployOpts;
  const turnGuard = turn === undefined ? "" : `${TURN_LOCK}${TURN_GUARD}`;
  const turnGuardParams =
    turn === undefined
      ? {}
      : { ...turnParams(valid.stackName, turn), LOCK_FILE: `${appDir}/${LOCK_NAME}` };
  const written = [
    [stackFile, deployOpts.stackContent],
    ...valid.configFiles.map((config) => [`${appDir}/${config.path}`, files.get(config.path)]),
  ] as [string, string][];
  for (const [file, content] of written) {
    const writeScript = buildScript(
      "swarm-write-file",
      { ...guard, ...turnGuardParams, FILE: file },
      writeFile(turnGuard),
    );
    await runChange(remote, valid, writeScript, content, `write ${file}`, turn);
  }

  // 2. Stream secrets via stdin into memory and deploy the Swarm stack: with --prune, but for a
  // stage, whose file leaves out what it must not change. Swarm refuses an update of a service it
  // is changing itself at that moment ("update out of sequence"), so that is tried again. The files
  // are checked once more under the lock: another deploy may have written its own meanwhile. The
  // values count only once their last line came: a connection that was cut ends them early.
  const deployScript = buildScript(
    "swarm-deploy",
    {
      ...guard,
      ...turnGuardParams,
      STACK_NAME: valid.stackName,
      STACK_FILE: stackFile,
      FILES: written.map(([file, content]) => `${sha256Hex(content)} ${file}`).join(" "),
    },
    `${SWARM_GUARD}
${turnGuard}${SAME_FILES}_whole=false
while IFS='	' read -r _k _b64; do
  [ -n "$_k" ] || continue
  if [ "$_k" = "${VALUES_END}" ]; then _whole=true; break; fi
  _v="$(printf '%s' "$_b64" | base64 -d)"
  export "$_k=$_v"
done
if [ "$_whole" != true ]; then
  echo "The connection was cut while the stack's values were sent, so nothing was deployed." >&2
  exit 1
fi
unset _k _b64 _v _whole
_try=1
until _out="$(docker stack deploy -c "$STACK_FILE" --with-registry-auth${stage === undefined ? " --prune" : ""} --resolve-image always "$STACK_NAME" 2>&1)"; do
  case "$_out" in *"update out of sequence"*) ;; *) _try=${DEPLOY_TRIES} ;; esac
  if [ "$_try" -ge ${DEPLOY_TRIES} ]; then
    printf '%s\\n' "$_out" >&2
    exit 1
  fi
  _try=$((_try + 1))
  sleep 3
done
`,
  );
  await runChange(
    remote,
    valid,
    deployScript,
    envStdin,
    stage === undefined
      ? `deploy Swarm stack "${valid.stackName}"`
      : `deploy ${stage === "before" ? "the data services" : "the release command"} of Swarm stack "${valid.stackName}"`,
    turn,
  );
  return { action: "deploy", stackName: valid.stackName };
}

// --- Shared Swarm add-on stacks (Feature 113, T11313, FR-11318) ---------------------------------

export const SWARM_ADDON_NAMES = [
  "monitoring",
  "beszel",
  "grafana-cloud",
  "gitea",
  "headscale",
  "portainer",
] as const;
export type SwarmAddonName = (typeof SWARM_ADDON_NAMES)[number];

const SWARM_ADDON_LABEL_PREFIX = "dev.opscrew.addon.";
const SWARM_ADDON_STACK_LABEL = "dev.opscrew.addon-stack";
const SWARM_ADDON_SPEC_HASH_LABEL = "dev.opscrew.addon-spec-sha256";
const SWARM_ADDON_OWNER_LABEL = "dev.opscrew.addon-owner";
const SWARM_ADDON_SETTINGS_LABEL = "dev.opscrew.addon-settings-sha256";
/** Docker label of an add-on's Swarm secrets, with the add-on's name. */
export const SWARM_ADDON_SECRET_LABEL = "dev.opscrew.addon-secret";
/** An add-on's Swarm secret: `opscrew-<addon>-<what>-<12 hex of its value's SHA-256>`. */
const SWARM_ADDON_SECRET_RE = /^opscrew-[a-z-]{1,40}-[0-9a-f]{12}$/;
const SWARM_ADDON_NODE_RE = /^[a-z0-9]{25}$/;
const SWARM_ADDON_SHA_RE = /^[0-9a-f]{64}$/;

/** Stack name for a shared Swarm add-on (`opscrew-<addon>`). */
export function swarmAddonStackName(addon: SwarmAddonName): string {
  return `opscrew-${addon}`;
}

/** Manager folder for a shared Swarm add-on's non-secret stack & config files. */
export function swarmAddonStackDir(addon: SwarmAddonName): string {
  return `${APPS_DIR}/_addons/${addon}`;
}

/** Live ownership & content-hash state of an existing Swarm add-on stack (L2, L3). */
export interface SwarmAddonLiveMeta {
  /** Value of `dev.opscrew.addon-stack` label if present on the stack's services. */
  addon?: string;
  /** Value of `dev.opscrew.addon-spec-sha256` label if present on the stack's services. */
  specSha256?: string;
  /** The app's stack whose project owns the add-on's settings (`dev.opscrew.addon-owner`). */
  owner?: string;
  /** Value of `dev.opscrew.addon-settings-sha256`: the hash of those settings. */
  settingsSha256?: string;
}

/**
 * Read-only inspection returning both:
 * - `users`: map of addon name -> sorted app stacks carrying `dev.opscrew.addon.<addon>`
 * - `managedStacks`: map of stack name -> what its services' labels record of an add-on (L2, L3).
 * - `secrets`: map of addon name -> sorted names of its Swarm secrets
 * - `usedSecrets`: map of stack name -> sorted names of the Swarm secrets its services use
 * A read that fails stops it: "nobody uses the add-on" must never come from one.
 */
export async function inspectSwarmAddonState(remote: RemoteExec): Promise<{
  users: Record<string, string[]>;
  managedStacks: Record<string, SwarmAddonLiveMeta>;
  secrets: Record<string, string[]>;
  usedSecrets: Record<string, string[]>;
}> {
  const script = buildScript(
    "swarm-addon-users",
    {},
    `_ids="$(docker service ls --quiet)"
for _id in $_ids; do
  if _line="$(docker service inspect --format '{{index .Spec.Labels "com.docker.stack.namespace"}} {{range $k, $v := .Spec.Labels}}{{$k}}={{$v}} {{end}}{{with .Spec.TaskTemplate.ContainerSpec}}{{range .Secrets}}@uses={{.SecretName}} {{end}}{{end}}' "$_id" 2>/dev/null)"; then
    printf '%s\\n' "$_line"
  else
    # Fine for a service removed meanwhile, not for one that is still there.
    _now="$(docker service ls --quiet)"
    case " $(printf '%s' "$_now" | tr '\\n' ' ') " in
      *" $_id "*) echo "A service of the Swarm could not be read." >&2; exit 1 ;;
    esac
  fi
done
docker secret ls --filter label=${SWARM_ADDON_SECRET_LABEL} --format '@secret {{.Label "${SWARM_ADDON_SECRET_LABEL}"}} {{.Name}}'
`,
  );
  const res = await remote.run(script, { timeoutMs: INSPECT_TIMEOUT_MS });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read Swarm add-on service labels (exit code ${res.exitCode}).`,
    );
  }
  const usage = new Map<string, Set<string>>();
  const managed = new Map<string, SwarmAddonLiveMeta>();
  const secrets = new Map<string, string[]>();
  const usedSecrets = new Map<string, string[]>();
  const RECORDED: Readonly<Record<string, keyof SwarmAddonLiveMeta>> = {
    [SWARM_ADDON_STACK_LABEL]: "addon",
    [SWARM_ADDON_SPEC_HASH_LABEL]: "specSha256",
    [SWARM_ADDON_OWNER_LABEL]: "owner",
    [SWARM_ADDON_SETTINGS_LABEL]: "settingsSha256",
  };
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    const [stack, ...rest] = line.split(/\s+/);
    if (!stack) continue;
    if (stack === "@secret") {
      const [addon, name] = rest;
      if (addon && name) secrets.set(addon, [...(secrets.get(addon) ?? []), name]);
      continue;
    }
    for (const pair of rest) {
      const eq = pair.indexOf("=");
      const key = eq > 0 ? pair.slice(0, eq) : pair;
      const val = eq > 0 ? pair.slice(eq + 1) : "";
      const recorded = RECORDED[key];
      if (recorded !== undefined && val !== "") {
        managed.set(stack, { ...managed.get(stack), [recorded]: val });
      } else if (key === "@uses" && val !== "") {
        usedSecrets.set(stack, [...new Set([...(usedSecrets.get(stack) ?? []), val])].sort());
      } else if (key.startsWith(SWARM_ADDON_LABEL_PREFIX)) {
        const addon = key.slice(SWARM_ADDON_LABEL_PREFIX.length);
        if (!addon) continue;
        let set = usage.get(addon);
        if (set === undefined) {
          set = new Set();
          usage.set(addon, set);
        }
        set.add(stack);
      }
    }
  }
  return {
    users: Object.fromEntries(
      [...usage.entries()].map(([addon, stacks]) => [addon, [...stacks].sort()]),
    ),
    managedStacks: Object.fromEntries([...managed.entries()]),
    secrets: Object.fromEntries([...secrets].map(([addon, names]) => [addon, names.sort()])),
    usedSecrets: Object.fromEntries(usedSecrets),
  };
}

/** The stack file OpsCrew deployed `addon` from, on the manager; `undefined` when there is none. */
export async function readSwarmAddonStackFile(
  remote: RemoteExec,
  addon: SwarmAddonName,
): Promise<string | undefined> {
  const res = await remote.run(
    buildScript(
      "swarm-addon-file",
      { FILE: `${swarmAddonStackDir(addon)}/swarm-stack.yaml` },
      `if [ -e "$FILE" ]; then cat "$FILE"; fi
`,
    ),
    { timeoutMs: INSPECT_TIMEOUT_MS },
  );
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read the stack file of the Swarm add-on ${addon} (exit code ${res.exitCode}).`,
    );
  }
  return res.stdout.trim() === "" ? undefined : res.stdout;
}

/**
 * Read-only query returning which Swarm stacks currently have a service labelled
 * `dev.opscrew.addon.<addon>` (FR-11318): maps addon name -> sorted stack names.
 */
export async function swarmAddonUsers(remote: RemoteExec): Promise<Record<string, string[]>> {
  return (await inspectSwarmAddonState(remote)).users;
}

/** Who shares an add-on's stack and what the change means for them, for who approves it. */
const addonSharing = {
  /** The other apps' stacks that use the add-on now. */
  usedBy: z.array(z.string().min(1).max(128)).optional(),
  notes: z.array(z.string().min(1).max(1000)).optional(),
};

/** Hash-bound plan for managing a shared Own Swarm add-on stack (`opscrew-<addon>`). */
export const SwarmAddonPlanSchema = z.discriminatedUnion("action", [
  z.strictObject({
    schemaVersion: z.literal(SWARM_HOST_PLAN_VERSION),
    action: z.literal("deploy"),
    addon: z.enum(SWARM_ADDON_NAMES),
    stackName: z.string().regex(/^opscrew-[a-z-]+$/),
    clusterId: z.string().min(1).max(128),
    dataNodeId: z.string().regex(SWARM_ADDON_NODE_RE),
    stackFilePath: z.string().min(1),
    stackSha256: z.string().regex(SWARM_ADDON_SHA_RE),
    configFiles: z.array(
      z.strictObject({
        path: z.string().regex(CONFIG_PATH_RE),
        sha256: z.string().regex(SWARM_ADDON_SHA_RE),
      }),
    ),
    envKeys: z.array(z.string().regex(ENV_KEY_RE)),
    replacingExisting: z.boolean().optional(),
    /** The Swarm secrets made before the stack, by name: each name ends in its value's hash. */
    secretNames: z.array(z.string().regex(SWARM_ADDON_SECRET_RE)).optional(),
    /** The add-on's secrets removed after it, which the stack no longer uses. */
    oldSecretNames: z.array(z.string().regex(SWARM_ADDON_SECRET_RE)).optional(),
    /** The Swarm secrets that are there and that it goes on using. */
    keptSecretNames: z.array(z.string().regex(SWARM_ADDON_SECRET_RE)).optional(),
    /**
     * The variables that keep their value: the manager reads each from the setting `name` of the
     * running service `service`, so it never leaves the server.
     */
    keptValues: z
      .array(
        z.strictObject({
          key: z.string().regex(ENV_KEY_RE),
          service: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
          name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
        }),
      )
      .optional(),
    ...addonSharing,
  }),
  z.strictObject({
    schemaVersion: z.literal(SWARM_HOST_PLAN_VERSION),
    action: z.literal("reuse"),
    addon: z.enum(SWARM_ADDON_NAMES),
    stackName: z.string().regex(/^opscrew-[a-z-]+$/),
    clusterId: z.string().min(1).max(128),
    /** Why a stack that differs from this project's stays as it is, and what to do about it. */
    reason: z.string().optional(),
  }),
  z.strictObject({
    schemaVersion: z.literal(SWARM_HOST_PLAN_VERSION),
    action: z.literal("remove"),
    addon: z.enum(SWARM_ADDON_NAMES),
    stackName: z.string().regex(/^opscrew-[a-z-]+$/),
    clusterId: z.string().min(1).max(128),
    stackDir: z.string().min(1),
    /** The add-on's Swarm secrets, removed with it. */
    secretNames: z.array(z.string().regex(SWARM_ADDON_SECRET_RE)).optional(),
    notes: addonSharing.notes,
  }),
  z.strictObject({
    schemaVersion: z.literal(SWARM_HOST_PLAN_VERSION),
    action: z.literal("keep"),
    addon: z.enum(SWARM_ADDON_NAMES),
    stackName: z.string().regex(/^opscrew-[a-z-]+$/),
    clusterId: z.string().min(1).max(128),
    usedBy: z.array(z.string()),
  }),
]);
export type SwarmAddonPlan = z.output<typeof SwarmAddonPlanSchema>;

/** `names` for a plan, sorted, or nothing: a plan without secrets keeps the hash it had. */
function secretNamesIn<Key extends "secretNames" | "oldSecretNames" | "keptSecretNames" | "usedBy">(
  key: Key,
  names: readonly string[],
): { [K in Key]?: string[] } {
  const sorted = [...new Set(names)].sort();
  return (sorted.length === 0 ? {} : { [key]: sorted }) as { [K in Key]?: string[] };
}

/**
 * Plans installing or updating a shared Own Swarm add-on stack (`opscrew-<addon>`):
 * - L2: if `opscrew-<addon>` exists on the Swarm without OpsCrew's `dev.opscrew.addon-stack=<addon>`
 *   managed marker (e.g., a user app named `monitoring`), refuses instead of reusing or overwriting.
 * - L3: if the managed stack already runs with the same `specSha256`, returns `action: "reuse"`;
 *   if its `specSha256` changed (pin, memory, or config update), returns `action: "deploy"` with
 *   `replacingExisting: true` so it updates in place.
 * - `keep` leaves a managed stack as it is (`"reuse"`), with the reason when it differs: whose
 *   settings it has decides that (`swarmAddonChange` of the templates), and a changed one names the
 *   other apps that use it.
 */
export function planSwarmAddonDeploy(
  facts: SwarmHostFacts,
  input: {
    addon: SwarmAddonName;
    dataNodeId: string;
    stackContent: string;
    configFiles?: readonly SwarmConfigFile[];
    envKeys?: readonly string[];
    /** Content hash of the desired add-on spec (`dev.opscrew.addon-spec-sha256`, L3). */
    specSha256?: string;
    /** Live managed stack markers from {@link inspectSwarmAddonState} (L2, L3). */
    managedStacks?: Readonly<Record<string, SwarmAddonLiveMeta>>;
    /** The stack's Swarm secrets, by name, as {@link applySwarmAddonPlan} gets their values. */
    secretNames?: readonly string[];
    /** The add-on's Swarm secrets there are now, from {@link inspectSwarmAddonState}. */
    liveSecretNames?: readonly string[];
    /** Its secrets that are there and stay in use, of {@link liveSecretNames}. */
    keptSecretNames?: readonly string[];
    /** The variables that keep the value a running service has. */
    keptValues?: readonly { key: string; service: string; name: string }[];
    /** The stack stays as it is; `reason` says why when it differs from this one. */
    keep?: { reason?: string };
    /** The other apps' stacks that use the add-on. */
    usedBy?: readonly string[];
    /** What the change means for the project that set the stack up. */
    notes?: readonly string[];
  },
): SwarmAddonPlan {
  if (!facts.active || !facts.controlAvailable || !facts.clusterId) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Cannot plan a Swarm add-on stack: this server is not an active Swarm manager.",
    );
  }
  const stackName = swarmAddonStackName(input.addon);
  const exists = facts.stacks.some((s) => s.name === stackName);
  const secretNames = input.secretNames ?? [];
  const liveSecretNames = input.liveSecretNames ?? [];
  const keptSecretNames = input.keptSecretNames ?? [];
  if (exists) {
    const live = input.managedStacks?.[stackName];
    if (input.managedStacks !== undefined && live?.addon !== input.addon) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A Swarm stack named "${stackName}" already exists without OpsCrew's managed add-on marker (${SWARM_ADDON_STACK_LABEL}=${input.addon}). OpsCrew refuses to reuse or overwrite a user-owned stack.`,
        {
          hint: `Rename or remove the existing "${stackName}" stack on your Swarm manager before enabling the ${input.addon} add-on.`,
        },
      );
    }
    const specChanged =
      input.specSha256 !== undefined &&
      live?.specSha256 !== undefined &&
      live.specSha256 !== input.specSha256;
    if (!specChanged || input.keep !== undefined) {
      return SwarmAddonPlanSchema.parse({
        schemaVersion: SWARM_HOST_PLAN_VERSION,
        action: "reuse",
        addon: input.addon,
        stackName,
        clusterId: facts.clusterId,
        ...(input.keep?.reason === undefined ? {} : { reason: input.keep.reason }),
      });
    }
  }
  const dir = swarmAddonStackDir(input.addon);
  const configs = [...(input.configFiles ?? [])]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((c) => ({ path: c.path, sha256: sha256Hex(c.content) }));
  const envKeys = [...new Set(input.envKeys ?? [])].sort();
  return SwarmAddonPlanSchema.parse({
    schemaVersion: SWARM_HOST_PLAN_VERSION,
    action: "deploy",
    addon: input.addon,
    stackName,
    clusterId: facts.clusterId,
    dataNodeId: input.dataNodeId,
    stackFilePath: `${dir}/swarm-stack.yaml`,
    stackSha256: sha256Hex(input.stackContent),
    configFiles: configs,
    envKeys,
    ...(exists ? { replacingExisting: true } : {}),
    ...secretNamesIn("secretNames", secretNames),
    ...secretNamesIn(
      "oldSecretNames",
      liveSecretNames.filter((name) => ![...secretNames, ...keptSecretNames].includes(name)),
    ),
    ...secretNamesIn("keptSecretNames", keptSecretNames),
    ...((input.keptValues ?? []).length === 0
      ? {}
      : {
          keptValues: [...(input.keptValues ?? [])].sort((a, b) => a.key.localeCompare(b.key)),
        }),
    ...secretNamesIn("usedBy", input.usedBy ?? []),
    ...((input.notes ?? []).length === 0 ? {} : { notes: input.notes }),
  });
}

/**
 * Plans removing a shared Own Swarm add-on stack (`opscrew-<addon>`):
 * - L2: refuses to remove a stack lacking `dev.opscrew.addon-stack=<addon>` (never touches user apps).
 * - If any OTHER stack still carries `dev.opscrew.addon.<addon>`, returns `action: "keep"` naming
 *   those stacks so turning an add-on off or destroying one app never removes a shared stack (FR-11318).
 */
export function planSwarmAddonRemove(
  facts: SwarmHostFacts,
  input: {
    addon: SwarmAddonName;
    /** The calling app's own stack name (excluded when checking other apps' usage). */
    ownerStack: string;
    /** Stacks currently carrying `dev.opscrew.addon.<addon>` (from {@link swarmAddonUsers}). */
    users: readonly string[];
    /** Live managed stack markers from {@link inspectSwarmAddonState} (L2). */
    managedStacks?: Readonly<Record<string, SwarmAddonLiveMeta>>;
    /** The add-on's Swarm secrets there are now, from {@link inspectSwarmAddonState}. */
    liveSecretNames?: readonly string[];
    /** What the removal means for the project that set the stack up. */
    notes?: readonly string[];
  },
): SwarmAddonPlan {
  if (!facts.active || !facts.controlAvailable || !facts.clusterId) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Cannot plan removing a Swarm add-on stack: this server is not an active Swarm manager.",
    );
  }
  const stackName = swarmAddonStackName(input.addon);
  const otherUsers = [...new Set(input.users.filter((s) => s !== input.ownerStack))].sort();
  const exists = facts.stacks.some((s) => s.name === stackName);
  if (
    exists &&
    input.managedStacks !== undefined &&
    input.managedStacks[stackName]?.addon !== input.addon
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Swarm stack "${stackName}" does not carry OpsCrew's managed add-on marker (${SWARM_ADDON_STACK_LABEL}=${input.addon}), so OpsCrew refuses to remove it.`,
      {
        hint: `Inspect "${stackName}" on your Swarm manager before removing it manually.`,
      },
    );
  }
  if (!exists || otherUsers.length > 0) {
    return SwarmAddonPlanSchema.parse({
      schemaVersion: SWARM_HOST_PLAN_VERSION,
      action: "keep",
      addon: input.addon,
      stackName,
      clusterId: facts.clusterId,
      usedBy: otherUsers,
    });
  }
  return SwarmAddonPlanSchema.parse({
    schemaVersion: SWARM_HOST_PLAN_VERSION,
    action: "remove",
    addon: input.addon,
    stackName,
    clusterId: facts.clusterId,
    stackDir: swarmAddonStackDir(input.addon),
    ...secretNamesIn("secretNames", input.liveSecretNames ?? []),
    ...((input.notes ?? []).length === 0 ? {} : { notes: input.notes }),
  });
}

/** Canonical SHA-256 hash of a {@link SwarmAddonPlan} bound by human approval. */
export function swarmAddonPlanHash(plan: SwarmAddonPlan): string {
  return sha256Hex(canonicalJson(SwarmAddonPlanSchema.parse(plan)));
}

/**
 * Shell lines that remove the Swarm secrets in `SECRETS`, again for up to 20 seconds: Docker refuses
 * one a service still uses, and such a one stays and is said (`@left <name>`).
 */
const REMOVE_ADDON_SECRETS = `for _secret in $SECRETS; do
  for _try in 1 2 3 4 5 6 7 8 9 10; do
    docker secret inspect "$_secret" >/dev/null 2>&1 || break
    docker secret rm "$_secret" >/dev/null 2>&1 && break
    sleep 2
  done
  if docker secret inspect "$_secret" >/dev/null 2>&1; then echo "@left $_secret"; fi
done
`;

/** The Swarm secrets that {@link REMOVE_ADDON_SECRETS} left, from its script's output. */
const secretsLeft = (stdout: string) =>
  [...stdout.matchAll(/^@left (\S+)$/gm)].map(([, name]) => name as string);

/**
 * Makes each of the plan's Swarm secrets that isn't there yet, its value on standard input: never in
 * an argument, a file or a message.
 */
async function createSwarmAddonSecrets(
  remote: RemoteExec,
  plan: Extract<SwarmAddonPlan, { action: "deploy" }>,
  values: Readonly<Record<string, string>>,
): Promise<void> {
  const names = plan.secretNames ?? [];
  const given = Object.keys(values).sort();
  if (
    given.join(" ") !== names.join(" ") ||
    names.some((name) => {
      const value = values[name] ?? "";
      return value === "" || !name.endsWith(`-${sha256Hex(value).slice(0, 12)}`);
    })
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The secrets for Swarm add-on stack "${plan.stackName}" are not the ones the approved plan names. Nothing was changed.`,
      { hint: "Run the command again and approve the new plan." },
    );
  }
  for (const name of names) {
    const script = buildScript(
      "swarm-addon-secret",
      { CLUSTER_ID: plan.clusterId, SECRET_NAME: name, ADDON: plan.addon },
      `${SWARM_GUARD}
IFS= read -r _b64
IFS= read -r _end
if [ "$_end" != "${VALUES_END}" ]; then
  echo "The connection was cut while a secret was sent, so nothing was deployed." >&2
  exit 1
fi
if ! docker secret inspect "$SECRET_NAME" >/dev/null 2>&1; then
  printf '%s' "$_b64" | base64 -d | docker secret create --label "${SWARM_ADDON_SECRET_LABEL}=$ADDON" "$SECRET_NAME" - >/dev/null
fi
`,
    );
    const res = await remote.run(script, {
      input: `${Buffer.from(values[name] as string, "utf8").toString("base64")}\n${VALUES_END}\n`,
      timeoutMs: DEPLOY_TIMEOUT_MS,
    });
    if (res.exitCode !== 0) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Making the Swarm secret "${name}" for add-on stack "${plan.stackName}" failed (exit code ${res.exitCode}).`,
      );
    }
  }
}

/**
 * Applies a hash-approved {@link SwarmAddonPlan} on the Own Swarm manager over SSH.
 * `"reuse"` and `"keep"` plans are safe no-ops. `"deploy"` streams env secrets strictly on stdin.
 */
export async function applySwarmAddonPlan(
  remote: RemoteExec,
  rawPlan: SwarmAddonPlan,
  options: {
    approvedHash?: string;
    stackContent?: string;
    configFiles?: readonly SwarmConfigFile[];
    env?: Readonly<Record<string, string>>;
    /** The values of the plan's `secretNames`, by name. */
    secrets?: Readonly<Record<string, string>>;
    allowDestroy?: boolean;
    confirmStackName?: string;
  } = {},
): Promise<{
  action: SwarmAddonPlan["action"];
  stackName: string;
  /** Secrets to remove that a service still used. */
  leftSecrets: string[];
}> {
  const plan = SwarmAddonPlanSchema.parse(rawPlan);
  if (plan.action === "reuse" || plan.action === "keep") {
    return { action: plan.action, stackName: plan.stackName, leftSecrets: [] };
  }
  const expected = swarmAddonPlanHash(plan);
  if (
    !options.approvedHash ||
    !isPlanHash(options.approvedHash) ||
    options.approvedHash !== expected
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `Approved hash does not match the Swarm add-on plan for "${plan.stackName}". Nothing was changed.`,
    );
  }
  const guard = { CLUSTER_ID: plan.clusterId };
  if (plan.action === "remove") {
    if (options.allowDestroy !== true || options.confirmStackName !== plan.stackName) {
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `Removing Swarm add-on stack "${plan.stackName}" requires allowDestroy and typed confirmation "${plan.stackName}".`,
      );
    }
    const script = buildScript(
      "swarm-addon-remove",
      {
        ...guard,
        STACK_NAME: plan.stackName,
        STACK_DIR: plan.stackDir,
        SECRETS: (plan.secretNames ?? []).join(" "),
      },
      `${SWARM_GUARD}
docker stack rm "$STACK_NAME" >/dev/null || true
rm -rf "$STACK_DIR"
${REMOVE_ADDON_SECRETS}`,
    );
    const res = await remote.run(script, { timeoutMs: DEPLOY_TIMEOUT_MS });
    if (res.exitCode !== 0) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Removing Swarm add-on stack "${plan.stackName}" failed (exit code ${res.exitCode}).`,
      );
    }
    return {
      action: "remove",
      stackName: plan.stackName,
      leftSecrets: secretsLeft(res.stdout),
    };
  }

  // action === "deploy"
  const stackContent = options.stackContent ?? "";
  if (sha256Hex(stackContent) !== plan.stackSha256) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `Swarm add-on stack content for "${plan.stackName}" does not match the approved digest.`,
    );
  }
  const givenConfigs = new Map((options.configFiles ?? []).map((c) => [c.path, c.content]));
  if (
    givenConfigs.size !== plan.configFiles.length ||
    plan.configFiles.some((c) => {
      const content = givenConfigs.get(c.path);
      return content === undefined || sha256Hex(content) !== c.sha256;
    })
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `Swarm add-on config files for "${plan.stackName}" do not match the approved digests.`,
    );
  }
  // B3: fail closed if any required env key interpolated by the stack is missing or empty.
  const keptValues = plan.keptValues ?? [];
  const givenKeys = plan.envKeys.filter((k) => !keptValues.some(({ key }) => key === k));
  const missingEnv = givenKeys.filter((k) => {
    const val = options.env?.[k];
    return val === undefined || val === "";
  });
  if (missingEnv.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cannot deploy Swarm add-on stack "${plan.stackName}": missing required environment ${missingEnv.length === 1 ? "value" : "values"} (${missingEnv.join(", ")}). Nothing was changed.`,
      {
        hint: "Provide the add-on's required secrets or configuration values and run the command again.",
      },
    );
  }
  await createSwarmAddonSecrets(remote, plan, options.secrets ?? {});
  const dir = swarmAddonStackDir(plan.addon);
  // The file takes its name once it is deployed, so what is there says what runs.
  const newFile = `${plan.stackFilePath}.new`;
  const written: [string, string][] = [
    [newFile, stackContent],
    ...plan.configFiles.map(
      (c) => [`${dir}/${c.path}`, givenConfigs.get(c.path) as string] as [string, string],
    ),
  ];
  for (const [file, content] of written) {
    const writeScript = buildScript("swarm-addon-write", { ...guard, FILE: file }, writeFile(""));
    const res = await remote.run(writeScript, { input: content, timeoutMs: DEPLOY_TIMEOUT_MS });
    if (res.exitCode !== 0) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Writing ${file} for Swarm add-on "${plan.stackName}" failed (exit code ${res.exitCode}).`,
      );
    }
  }
  const envLines = [
    ...givenKeys.map(
      (k) => `${k}\t${Buffer.from(options.env?.[k] as string, "utf8").toString("base64")}`,
    ),
    VALUES_END,
  ].join("\n");
  const deployScript = buildScript(
    "swarm-addon-deploy",
    {
      ...guard,
      STACK_NAME: plan.stackName,
      STACK_FILE: plan.stackFilePath,
      SECRETS: (plan.oldSecretNames ?? []).join(" "),
      KEPT: keptValues.map(({ key, service, name }) => `${key}/${service}/${name}`).join(" "),
    },
    `${SWARM_GUARD}
_whole=false
while IFS='	' read -r _k _b64; do
  [ -n "$_k" ] || continue
  if [ "$_k" = "${VALUES_END}" ]; then _whole=true; break; fi
  _v="$(printf '%s' "$_b64" | base64 -d)"
  export "$_k=$_v"
done
if [ "$_whole" != true ]; then
  echo "The connection was cut while add-on values were sent, so nothing was deployed." >&2
  exit 1
fi
for _kept in $KEPT; do
  _k="\${_kept%%/*}"
  _name="\${_kept##*/}"
  _service="\${_kept#*/}"
  _service="\${_service%/*}"
  _v="$(docker service inspect --format '{{range .Spec.TaskTemplate.ContainerSpec.Env}}{{println .}}{{end}}' "\${STACK_NAME}_$_service" | sed -n "s/^$_name=//p")"
  if [ -z "$_v" ]; then
    echo "The running stack has no value for $_k any more, so nothing was deployed." >&2
    exit 1
  fi
  export "$_k=$_v"
done
unset _k _b64 _v _whole _kept _name _service
docker stack deploy -c "$STACK_FILE.new" --with-registry-auth --prune --resolve-image always "$STACK_NAME"
mv "$STACK_FILE.new" "$STACK_FILE"
${REMOVE_ADDON_SECRETS}`,
  );
  const res = await remote.run(deployScript, {
    input: `${envLines}\n`,
    timeoutMs: DEPLOY_TIMEOUT_MS,
  });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Deploying Swarm add-on stack "${plan.stackName}" failed (exit code ${res.exitCode}).`,
    );
  }
  return { action: "deploy", stackName: plan.stackName, leftSecrets: secretsLeft(res.stdout) };
}
