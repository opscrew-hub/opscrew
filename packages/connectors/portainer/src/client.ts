import type { DockerTransport } from "@opscrew/contracts";
import { OpsCrewError, parseAnswer, Redactor, realSleep, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import {
  type ContainerFigures,
  type ContainerLogLine,
  containerFigures,
  dockerStatsSchema,
  execOutput,
  logLines,
  type ServiceLogResult,
  type StackServiceState,
  serviceLogLines,
  stackServiceSchema,
  stackServices,
  stackTaskSchema,
} from "./docker";
import {
  COMPOSE_ONEOFF_LABEL,
  COMPOSE_PROJECT_LABEL,
  COMPOSE_SERVICE_LABEL,
  OPSCREW_APP_LABEL,
  PREVIEW_LABEL,
  SWARM_NODE_LABEL,
  SWARM_SERVICE_LABEL,
  SWARM_STACK_LABEL,
  SwarmConfigNameSchema,
  VolumeNameSchema,
} from "./names";
import {
  type PinnedRequest,
  type PinnedRequestInit,
  type PinnedResponse,
  type PinnedStream,
  PortainerCertificateError,
  type PortainerEndpoint,
  PortainerNoAnswerError,
  parsePortainerEndpoint,
  pinnedRequest,
  pinnedStream,
} from "./pinned";
import { checkKey, fingerprint, WEBHOOK_FINGERPRINT_NAME } from "./values";

/** Default time one request to Portainer may take. */
export const PORTAINER_REQUEST_TIMEOUT_MS = 30_000;
const USER_AGENT = "opscrew-connector-portainer/0.1.0";
/**
 * Where in Portainer the access token OpsCrew uses is created, as the start of a sentence: callers
 * continue it with ", then set PORTAINER_API_KEY to it…" or ", set PORTAINER_API_KEY to it, then …".
 */
export const PORTAINER_TOKEN_STEPS =
  "In Portainer, open your user menu → My account → Access tokens and add a token (for an administrator, or for a user who may manage stacks on the environment)";
const TOKEN_HINT = `${PORTAINER_TOKEN_STEPS}, then set PORTAINER_API_KEY to it.`;
/** What a 403 means for registry entries, as an access the user can grant. */
const REGISTRY_ACCESS = "manage registries (administrators only)";

// --- What the client returns (secrets are dropped while parsing) --------------------------------

/** `GET /api/system/version`. */
export interface PortainerVersionInfo {
  version: string;
  /** The Compose version Portainer deploys stacks with. */
  composeVersion?: string;
  /** The Docker client version bundled with Portainer. */
  dockerVersion?: string;
}

/** The token's user (`GET /api/users/me`). */
export interface PortainerUser {
  id: number;
  username: string;
  /** Portainer role 1 is an administrator, 2 a regular ("limited") user. */
  role: "admin" | "user";
}

/** An environment the token's user may see (`GET /api/endpoints`). */
export interface PortainerEnvironment {
  id: number;
  name: string;
  /** Portainer's environment type (1 Docker, 2 agent on Docker, 3 ACI, 4 Edge, 5–7 Kubernetes). */
  type: number;
  /** 1 up, 2 down. */
  status?: number;
  /** From the latest snapshot, when Portainer has one. */
  swarm?: boolean;
}

/** The parts of Docker's `/info` OpsCrew reads. */
export interface DockerInfo {
  architecture?: string;
  serverVersion?: string;
  swarmActive: boolean;
  /** Swarm cluster ID (`Swarm.Cluster.ID`), present when the node is a Swarm manager. */
  swarmId?: string;
  /** True when the local node is a Swarm manager (`Swarm.ControlAvailable`). */
  swarmControlAvailable?: boolean;
  /** The id of the Swarm node that answered (`Swarm.NodeID`). */
  swarmNodeId?: string;
  /** Total nodes in the Swarm (`Swarm.Nodes`), when reported by a manager. */
  swarmNodes?: number;
  /** Total managers in the Swarm (`Swarm.Managers`), when reported by a manager. */
  swarmManagers?: number;
  /** The host's CPUs (`NCPU`). */
  cpus?: number;
  /** The host's memory (`MemTotal`). */
  memoryBytes?: number;
}

/**
 * A Docker Swarm service, reduced to its id, name, stack namespace, published ports and the configs
 * its spec uses.
 */
export interface SwarmServiceSummary {
  id: string;
  name: string;
  /** Value of the `com.docker.stack.namespace` label, when the service belongs to a stack. */
  stack?: string;
  publishedPorts: number[];
  /** Published ports with transport protocol when reported by Docker (`tcp` or `udp`). */
  publishedPortSpecs?: { port: number; protocol: "tcp" | "udp" }[];
  /** The names of the Swarm configs its current spec uses (a failed update rolls back to them). */
  configs: string[];
  /** The names of the Swarm secrets its current spec uses, when it uses any. */
  secrets?: string[];
  /** Add-on names declared via `dev.opscrew.addon.<addon>` labels on this service (FR-11318). */
  addonLabels?: string[];
  /** The image its spec names, as Docker gives it. */
  image?: string;
  /** When the service was created (Docker's `CreatedAt`); an update keeps it. */
  createdAt?: string;
  /** How many tasks its spec asks for (`0`: scaled to none), when it is a replicated service. */
  replicas?: number;
  /** Its `dev.opscrew.preview` label: the app whose pull request's preview it is of. */
  previewOf?: string;
}

/** Docker label of an add-on's Swarm secrets, with the add-on's name. */
export const SWARM_ADDON_SECRET_LABEL = "dev.opscrew.addon-secret";

/** A Docker Swarm config, reduced to its name, the SHA-256 (hex) of its data and its app. */
export interface SwarmConfigSummary {
  name: string;
  sha256: string;
  /** Its `opscrew.app` label: the app OpsCrew created it for (absent on one made elsewhere). */
  app?: string;
}

/** A container, reduced to its id, Compose project and service and the host ports it publishes. */
export interface ContainerSummary {
  /** Docker's container id (for the container reads). */
  id: string;
  project?: string;
  /** Its Compose service; absent for a one-off container (`docker compose run`). */
  service?: string;
  /**
   * For a Swarm stack's task: the stack, the service (`<stack>_<service>`) and the id of the node
   * it runs on.
   */
  swarm?: { stack: string; service: string; node: string };
  /**
   * The node it is on, by its host name, as Portainer's agents say it on a Swarm: what a call on
   * this container takes as its `node`. Absent when a single Docker answered the list.
   */
  nodeName?: string;
  /** The image it runs, as Docker gives it. */
  image?: string;
  running: boolean;
  publishedPorts: number[];
  /** Published ports with transport protocol when reported by Docker (`tcp` or `udp`). */
  publishedPortSpecs?: { port: number; protocol: "tcp" | "udp" }[];
}

/** What `containerInspect` keeps of a container (never its `Config.Env`). */
export interface ContainerInspection {
  /** Restarts since the container was created (a deploy creates new ones). */
  restartCount: number;
  /** `State.StartedAt`, as Docker gives it. */
  startedAt: string;
  /** `HostConfig.Memory`; absent when the container has no limit. */
  memoryLimitBytes?: number;
  /** `Config.Cmd`, the command it started with; absent when Docker gives none. */
  command?: string[];
  /** `Config.Entrypoint`; absent when Docker gives none. */
  entrypoint?: string[];
  /** `State.Status`: `created`, `running`, `exited`…; absent when Docker gives none. */
  state?: string;
  /** `State.Health.Status` (`starting`, `healthy`, `unhealthy`); absent without a health check. */
  health?: string;
}

/** What `networkInspect` keeps of a Docker network. */
export interface NetworkInspection {
  name: string;
  /** `Internal`: the network has no route out of the Docker host. */
  internal: boolean;
  /** `true` for a Swarm's network that encrypts the traffic between the nodes; absent otherwise. */
  encrypted?: true;
}

/** A Docker volume, reduced to its name and its Compose project or Swarm stack. */
export interface VolumeSummary {
  name: string;
  /** Its Compose project, or its Swarm stack (`com.docker.stack.namespace`). */
  project?: string;
  /** Its `dev.opscrew.preview` label: the app whose pull request's preview it is of. */
  previewOf?: string;
  /** The node it is on, as {@link ContainerSummary.nodeName}: each node has volumes of its own. */
  nodeName?: string;
}

/** A registry entry (its password is never returned by Portainer, nor kept). */
export interface RegistrySummary {
  id: number;
  name: string;
  url: string;
  type?: number;
}

/** A registry entry as an administrator sees it, with the environments it is granted on. */
export interface RegistryEntry extends RegistrySummary {
  environments: number[];
}

/** A stack, without its environment values or webhook id (both secrets). */
export interface StackDetails {
  id: number;
  name: string;
  /** 1 Swarm, 2 Compose, 3 Kubernetes. */
  type?: number;
  environmentId?: number;
  /** 1 active, 2 inactive, 3 deploying, 4 error. */
  status?: number;
  /** Portainer's deploy history; `time` is Portainer's Unix time of the entry. */
  deploymentStatus: { status: number; message?: string; time?: number }[];
  /** The names of the stack's `Env` entries; values are never kept. */
  envKeys: string[];
  /** With a value key: `valueFingerprints(key, Env)` of the values Portainer holds. */
  envFingerprints?: Record<string, string>;
  autoUpdate?: {
    webhook: boolean;
    forcePullImage: boolean;
    forceUpdate: boolean;
    interval?: string;
    /** With a value key: the webhook id's fingerprint (`valueFingerprints(key, { webhook })`). */
    webhookFingerprint?: string;
  };
  /** Git stacks only; the URL without any login, and only whether authentication is on. */
  gitConfig?: {
    url?: string;
    referenceName?: string;
    configFilePath?: string;
    authenticated: boolean;
  };
}

/** One `Env` entry sent to Portainer (values are secrets). */
export interface EnvPair {
  name: string;
  value: string;
}

/** Input for {@link PortainerClient.createGitStack} and the Git updates. */
export interface GitStackInput {
  name: string;
  repositoryUrl: string;
  referenceName: string;
  composeFile: string;
  /** For private repositories: a read-only token (secret). */
  authentication?: { username: string; password: string };
  /** The stack webhook's UUID (secret). */
  webhookId: string;
  env: readonly EnvPair[];
}

/** Input for {@link PortainerClient.createStringStack} and {@link PortainerClient.updateStringStack}. */
export interface StringStackInput {
  name: string;
  compose: string;
  env: readonly EnvPair[];
}

/** Typed calls to Portainer's API; zod-validated, ids are parsed numbers, the token is redacted. */
export interface PortainerClient {
  /**
   * True when requests go over HTTPS to the confirmed certificate fingerprint; false for plain
   * HTTP to this computer.
   */
  readonly pinned: boolean;
  /** `GET /api/system/status` (no token). */
  systemStatus(): Promise<{ version: string }>;
  /** `GET /api/system/version`. */
  systemVersion(): Promise<PortainerVersionInfo>;
  /** `GET /api/users/me`. */
  currentUser(): Promise<PortainerUser>;
  /** `GET /api/endpoints`. */
  listEnvironments(): Promise<PortainerEnvironment[]>;
  /**
   * Docker's API on the environment through Portainer's proxy (`/api/endpoints/{id}/docker/…`),
   * streaming both ways with no fixed timeout. Answers come back with any status; errors never
   * name the token. Every request goes to the Swarm node `node` ({@link swarmNodeName}): without
   * one, Portainer's agents answer from any node. Lists still cover every node.
   */
  dockerProxyTransport(environmentId: number, node: string | undefined): DockerTransport;
  /** `GET /api/endpoints/{id}/docker/info`. */
  dockerInfo(environmentId: number): Promise<DockerInfo>;
  /** `GET /api/endpoints/{id}/docker/swarm` (manager node only; returns cluster ID). */
  swarmInfo(environmentId: number): Promise<{ id: string }>;
  /**
   * The host name of the Swarm node `nodeId` (`GET …/docker/nodes`), as the calls below take it as
   * their `node`: with Portainer's agent on several nodes, a call about a container, a volume or a
   * network reaches the node it names, and any node when it names none. Portainer on Docker's
   * socket ignores it. Stops when the Swarm has no such node, when it is down or Portainer can't
   * reach it, and when an agent answers on another node of its name too, which the agents can't tell
   * apart.
   */
  swarmNodeName(environmentId: number, nodeId: string): Promise<string>;
  /** `GET /api/endpoints/{id}/docker/services` (Swarm manager only). */
  listSwarmServices(environmentId: number): Promise<SwarmServiceSummary[]>;
  /**
   * How each service of the Swarm stack `stack` and its tasks do (Swarm manager only), from
   * `GET …/docker/services` and `…/docker/tasks`. Which of `values` (by a name each, registered
   * with the redactor) a service's variables hold is answered by name: no variable of a service
   * leaves the client but its `OPSCREW_RELEASE`.
   */
  swarmStackState(
    environmentId: number,
    stack: string,
    values: Readonly<Record<string, string>>,
  ): Promise<StackServiceState[]>;
  /**
   * `GET …/docker/services/{id}/logs?stdout=1&stderr=1&timestamps=1&tail=N[&since=S]` (Swarm
   * manager only): the last `tail` lines across all tasks of the service (all nodes, the finished
   * ones Swarm still keeps included), sorted by time, plus any partial-stream warning when a node
   * is unavailable. `since` is whole Unix seconds or `<seconds>.<nanoseconds>`.
   */
  serviceLogs(
    environmentId: number,
    serviceId: string,
    options: { tail: number; since?: number | string },
  ): Promise<ServiceLogResult>;
  /** `GET /api/endpoints/{id}/docker/configs` (Swarm manager only): those named `opscrew-…`. */
  listSwarmConfigs(environmentId: number): Promise<SwarmConfigSummary[]>;
  /**
   * `POST /api/endpoints/{id}/docker/configs/create` (Swarm manager only), labelled
   * `opscrew.app=<app>`.
   */
  createSwarmConfig(
    environmentId: number,
    input: { name: string; content: string; app: string },
  ): Promise<void>;
  /**
   * `DELETE /api/endpoints/{id}/docker/configs/{name}` (Swarm manager only): `in-use` when Docker
   * refuses because a service still uses it (left for a later run), `absent` when it is gone.
   */
  removeSwarmConfig(environmentId: number, name: string): Promise<"removed" | "absent" | "in-use">;
  /**
   * `GET /api/endpoints/{id}/docker/secrets` (Swarm manager only): the names of the add-ons' Swarm
   * secrets, each with its add-on. Docker never gives a secret's value back.
   */
  listSwarmAddonSecrets(environmentId: number): Promise<{ name: string; addon: string }[]>;
  /** `POST /api/endpoints/{id}/docker/secrets/create` (Swarm manager only), labelled with `addon`. */
  createSwarmAddonSecret(
    environmentId: number,
    input: { name: string; value: string; addon: string },
  ): Promise<void>;
  /** `DELETE /api/endpoints/{id}/docker/secrets/{name}`: as {@link removeSwarmConfig}. */
  removeSwarmSecret(environmentId: number, name: string): Promise<"removed" | "absent" | "in-use">;
  /** `GET /api/endpoints/{id}/docker/containers/json?all=1` (an administrator sees all). */
  listContainers(environmentId: number): Promise<ContainerSummary[]>;
  /**
   * `GET …/docker/containers/{id}/logs?stdout=1&stderr=1&timestamps=1&tail=N[&since=S]`: the last
   * `tail` lines, sorted by time. `since` is whole Unix seconds or `<seconds>.<nanoseconds>`; to
   * follow, poll with `sinceAfter(last line's time)` (Portainer buffers `follow=1` for ~40 s).
   * `node` here and below: the node the container is on ({@link ContainerSummary.nodeName}).
   */
  containerLogs(
    environmentId: number,
    containerId: string,
    options: { tail: number; since?: number | string; node: string | undefined },
  ): Promise<ContainerLogLine[]>;
  /**
   * `GET …/docker/containers/{id}/stats?stream=false` (without `one-shot`, so Docker takes two
   * samples, 1–2 s). The memory limit is {@link containerInspect}'s.
   */
  containerStats(
    environmentId: number,
    containerId: string,
    node: string | undefined,
  ): Promise<ContainerFigures>;
  /** `GET …/docker/containers/{id}/json`, reduced to {@link ContainerInspection}. */
  containerInspect(
    environmentId: number,
    containerId: string,
    node: string | undefined,
  ): Promise<ContainerInspection>;
  /**
   * `GET /api/endpoints/{id}/docker/networks/{name}` on `node`; `undefined` when it has none. A
   * Swarm's networks are all on a manager, on a worker only those its containers use.
   */
  networkInspect(
    environmentId: number,
    name: string,
    node: string | undefined,
  ): Promise<NetworkInspection | undefined>;
  /**
   * Runs `command` in a running container through Docker's exec (`POST …/containers/{id}/exec`,
   * `POST …/exec/{id}/start`, `GET …/exec/{id}/json`) with no stdin and no TTY, `env` only in its
   * environment (each value registered with the redactor; never in the command), and returns its
   * exit code. Its output is read and dropped: it can quote a value.
   */
  containerExec(
    environmentId: number,
    containerId: string,
    input: {
      command: readonly string[];
      env: Readonly<Record<string, string>>;
      node: string | undefined;
    },
  ): Promise<number>;
  /**
   * {@link containerExec} for a command whose output says nothing secret by itself: returns what it
   * wrote to stdout, redacted like every text of the client's, with its exit code. It waits at most
   * `timeoutMs` (default 2 minutes).
   */
  containerExecOutput(
    environmentId: number,
    containerId: string,
    input: { command: readonly string[]; timeoutMs?: number; node: string | undefined },
  ): Promise<{ exitCode: number; output: string }>;
  /**
   * `GET /api/endpoints/{id}/docker/volumes`: every volume, on a Swarm those of every node
   * Portainer's agents reach, with its Compose project or Swarm stack
   * (`com.docker.stack.namespace`) as `project`.
   */
  listVolumes(environmentId: number): Promise<VolumeSummary[]>;
  /**
   * `POST /api/endpoints/{id}/docker/volumes/create` on the Swarm node `node`
   * ({@link swarmNodeName}), labelled as the Swarm stack `stack`'s. Docker leaves one of that name
   * there as it is.
   */
  createStackVolume(
    environmentId: number,
    input: { name: string; stack: string; node: string },
  ): Promise<void>;
  /** `DELETE /api/endpoints/{id}/docker/volumes/{name}` on `node`; `absent` when it has none. */
  removeVolume(
    environmentId: number,
    name: string,
    node: string | undefined,
  ): Promise<"removed" | "absent">;
  /** `GET /api/endpoints/{id}/registries`: the entries the token's user may use there. */
  listEnvironmentRegistries(environmentId: number): Promise<RegistrySummary[]>;
  /** `GET /api/registries` (administrators only). */
  listRegistries(): Promise<RegistryEntry[]>;
  /** `POST /api/registries`: a Custom (type 3) entry with a login. */
  createRegistry(input: {
    name: string;
    url: string;
    username: string;
    password: string;
  }): Promise<{ id: number }>;
  /**
   * `PUT /api/registries/{id}`: sends the entry's name, URL and login (a replaced token).
   * `RegistryAccesses` is left out; apply grants the entry again afterwards all the same.
   */
  updateRegistry(
    registryId: number,
    input: { name: string; url: string; username: string; password: string },
  ): Promise<void>;
  /** `PUT /api/endpoints/{id}/registries/{registryId}`: lets `userId` use the entry there. */
  grantRegistry(environmentId: number, registryId: number, userId: number): Promise<void>;
  /** `DELETE /api/registries/{id}`. */
  removeRegistry(registryId: number): Promise<"removed" | "absent">;
  /** `GET /api/stacks` on one environment. */
  listStacks(environmentId: number): Promise<StackDetails[]>;
  /** `GET /api/stacks/{id}`; `undefined` when Portainer has no such stack. */
  getStack(stackId: number): Promise<StackDetails | undefined>;
  /** `GET /api/stacks/{id}/file`. */
  getStackFile(stackId: number): Promise<string>;
  /** `POST /api/stacks/create/standalone/repository?endpointId=N` (deploys asynchronously). */
  createGitStack(environmentId: number, input: GitStackInput): Promise<StackDetails>;
  /** `POST /api/stacks/create/swarm/repository?endpointId=N` with `SwarmID` (deploys asynchronously). */
  createSwarmGitStack(
    environmentId: number,
    swarmId: string,
    input: GitStackInput,
  ): Promise<StackDetails>;
  /** `POST /api/stacks/{id}/git?endpointId=N`: saves the Git settings (no redeploy). */
  updateGitStack(
    stackId: number,
    environmentId: number,
    input: Omit<GitStackInput, "name"> & { prune?: boolean },
  ): Promise<StackDetails>;
  /** `PUT /api/stacks/{id}/git/redeploy?endpointId=N` (asynchronous). */
  redeployGitStack(
    stackId: number,
    environmentId: number,
    input: Pick<GitStackInput, "referenceName" | "authentication" | "env"> & { prune?: boolean },
  ): Promise<StackDetails>;
  /** `POST /api/stacks/create/standalone/string?endpointId=N` (deploys asynchronously). */
  createStringStack(environmentId: number, input: StringStackInput): Promise<StackDetails>;
  /** `POST /api/stacks/create/swarm/string?endpointId=N` with `SwarmID` (deploys asynchronously). */
  createSwarmStringStack(
    environmentId: number,
    swarmId: string,
    input: StringStackInput,
  ): Promise<StackDetails>;
  /**
   * `PUT /api/stacks/{id}?endpointId=N` with the full `Env` (asynchronous). `keepEnv` names the
   * variables that keep the value the stack has: read again here, they never leave the client.
   */
  updateStringStack(
    stackId: number,
    environmentId: number,
    input: Omit<StringStackInput, "name"> & { prune?: boolean; keepEnv?: readonly string[] },
  ): Promise<StackDetails>;
  /** `POST /api/stacks/{id}/start?endpointId=N`: starts a stopped stack again. */
  startStack(stackId: number, environmentId: number): Promise<StackDetails>;
  /** `POST /api/stacks/{id}/stop?endpointId=N`. */
  stopStack(stackId: number, environmentId: number): Promise<void>;
  /** `DELETE /api/stacks/{id}?endpointId=N`. */
  removeStack(stackId: number, environmentId: number): Promise<"removed" | "absent">;
  /** Registers a secret with the client's redactor (errors are redacted with it). */
  registerSecret(value: string, label: string): void;
  /** Redacts the token and every registered secret from `text`. */
  redact(text: string): string;
}

/** A refusal or failure Portainer answered with; `status` is the HTTP status. */
export class PortainerApiError extends OpsCrewError {
  readonly status: number;

  constructor(
    code: "CREDENTIALS_INVALID" | "PROVIDER_ERROR",
    status: number,
    message: string,
    hint: string,
  ) {
    super(code, message, { hint });
    this.name = "PortainerApiError";
    this.status = status;
  }
}

/** What a proxy in front of Portainer answers when it gives up on Portainer (52x: Cloudflare's). */
const GATEWAY_STATUSES = new Set([502, 503, 504, 520, 522, 524]);

/**
 * True when `error` leaves open what became of a request: Portainer got it, but a proxy in front of
 * it gave up on the answer, or none came. A refusal of Portainer's own is false.
 */
export function answerLost(error: unknown): boolean {
  return (
    error instanceof PortainerNoAnswerError ||
    (error instanceof PortainerApiError && GATEWAY_STATUSES.has(error.status))
  );
}

/** Options for {@link portainerClient}. */
export interface PortainerClientDeps {
  /** The request function; defaults to {@link pinnedRequest} for the endpoint. */
  request?: PinnedRequest;
  /** Shared redactor; a private one is used when omitted. The token is always registered. */
  redactor?: Redactor;
  /** The streaming request function; defaults to {@link pinnedStream} for the endpoint. */
  stream?: PinnedStream;
  /** Per-request timeout (default {@link PORTAINER_REQUEST_TIMEOUT_MS}). */
  timeoutMs?: number;
  /** Waits between reads of how an exec ended (default: a real sleep). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * The local value key (at least 16 bytes). While parsing a stack, its `Env` values and webhook
   * id become keyed fingerprints and are dropped; without it only the keys are kept.
   */
  valueKey?: Uint8Array;
}

/**
 * The Portainer client for one endpoint and access token (`PORTAINER_API_KEY`). The endpoint is
 * validated first (HTTPS with a pinned certificate, or HTTP to this computer); the token is sent
 * only as `X-API-Key` and never appears in errors.
 */
export function portainerClient(
  endpoint: PortainerEndpoint,
  token: string,
  deps: PortainerClientDeps = {},
): PortainerClient {
  const target = parsePortainerEndpoint(endpoint);
  if (typeof token !== "string" || !/^[\x21-\x7e]{8,512}$/.test(token)) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      "PORTAINER_API_KEY is not set to an access token.",
      {
        hint: TOKEN_HINT,
      },
    );
  }
  const redactor = deps.redactor ?? new Redactor();
  redactor.addLiteral(token, "PORTAINER_API_KEY");
  const request = deps.request ?? pinnedRequest(endpoint);
  const stream = deps.stream ?? pinnedStream(endpoint);
  const timeoutMs = deps.timeoutMs ?? PORTAINER_REQUEST_TIMEOUT_MS;
  const sleep = deps.sleep ?? realSleep;
  if (deps.valueKey !== undefined) checkKey(deps.valueKey);
  const stackSchema = stackSchemaFor(deps.valueKey);

  type CallSpec = Omit<PinnedRequestInit, "headers" | "timeoutMs" | "body"> & {
    action: string;
    /** This request's timeout, when it may take longer than the client's. */
    timeoutMs?: number;
    /** The Swarm node it goes to, by its host name. */
    node?: string | undefined;
    /** What a 403 means here, as an access the user can grant. */
    access?: string;
    /** What to do about a 403, when the default hint does not fit. */
    forbiddenHint?: string;
    body?: unknown;
    auth?: false;
    notFound?: "absent";
  };

  /** Sends one request; a refusal or failure becomes a {@link PortainerApiError}. */
  async function send(spec: CallSpec): Promise<PinnedResponse | "absent"> {
    const headers: Record<string, string> = {
      Accept: spec.raw === true ? DOCKER_STREAM_TYPES : "application/json",
      "User-Agent": USER_AGENT,
    };
    if (spec.auth !== false) headers["X-API-Key"] = token;
    if (spec.body !== undefined) headers["Content-Type"] = "application/json";
    Object.assign(headers, nodeHeader(spec.node));
    const response = await request({
      method: spec.method,
      path: spec.path,
      headers,
      timeoutMs: spec.timeoutMs ?? timeoutMs,
      ...(spec.body !== undefined && { body: JSON.stringify(spec.body) }),
      ...(spec.raw === true && { raw: true }),
    }).catch((error: unknown) => {
      throw redactError(error, redactor);
    });
    if (response.status === 404 && spec.notFound === "absent") return "absent";
    if (response.status < 200 || response.status >= 300) {
      throw apiError(response.status, response.body, spec, redactor);
    }
    return response;
  }

  async function call<S extends z.ZodType>(
    spec: CallSpec & { schema?: S },
  ): Promise<z.output<S> | "absent" | undefined> {
    const response = await send(spec);
    if (response === "absent") return "absent";
    if (spec.schema === undefined) return undefined;
    let json: unknown;
    try {
      json = JSON.parse(response.body);
    } catch {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Portainer returned invalid JSON when asked to ${spec.action}.`,
        {
          hint: "Check that the address is Portainer's (not a proxy's login page), then try again.",
        },
      );
    }
    return parseAnswer(
      spec.schema,
      json,
      "Portainer",
      spec.action,
      "OpsCrew supports Portainer 2.45 or newer; if yours is, please report this to OpsCrew.",
    );
  }

  const get = async <S extends z.ZodType>(
    path: string,
    schema: S,
    action: string,
    access?: string,
  ): Promise<z.output<S>> =>
    (await call({ method: "GET", path, schema, action, ...(access && { access }) })) as z.output<S>;

  const stackBody = async (
    method: "POST" | "PUT",
    path: string,
    body: unknown,
    action: string,
    timeoutMs?: number,
  ): Promise<StackDetails> =>
    (await call({
      method,
      path,
      body,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      schema: stackSchema,
      action,
      access: STACK_ACCESS,
    })) as StackDetails;

  async function dockerInfo(environmentId: number): Promise<DockerInfo> {
    const info = await get(
      `/api/endpoints/${id(environmentId)}/docker/info`,
      dockerInfoSchema,
      "read the environment's Docker information",
      "use the environment",
    );
    const swarm = info.Swarm;
    const swarmId = swarm?.Cluster?.ID?.trim();
    return {
      ...(info.Architecture && { architecture: info.Architecture }),
      ...(info.ServerVersion && { serverVersion: info.ServerVersion }),
      swarmActive: swarm?.LocalNodeState === "active",
      ...(swarmId !== undefined && swarmId !== "" && { swarmId }),
      ...(swarm?.ControlAvailable !== undefined && {
        swarmControlAvailable: swarm.ControlAvailable,
      }),
      ...(swarm?.NodeID !== undefined && swarm.NodeID !== "" && { swarmNodeId: swarm.NodeID }),
      ...(swarm?.Nodes !== undefined && { swarmNodes: swarm.Nodes }),
      ...(swarm?.Managers !== undefined && { swarmManagers: swarm.Managers }),
      ...(info.NCPU !== undefined && { cpus: info.NCPU }),
      ...(info.MemTotal !== undefined && { memoryBytes: info.MemTotal }),
    };
  }

  async function environments(): Promise<PortainerEnvironment[]> {
    const list = await get("/api/endpoints", z.array(endpointSchema), "list its environments");
    return list.map((endpoint) => ({
      id: endpoint.Id,
      name: endpoint.Name,
      type: endpoint.Type,
      ...(endpoint.Status !== undefined && { status: endpoint.Status }),
      ...(endpoint.Snapshots?.[0]?.Swarm !== undefined && {
        swarm: endpoint.Snapshots[0].Swarm,
      }),
    }));
  }

  /** Every container as Docker lists it: on a Swarm, of each node whose agent answers. */
  const listed = (environmentId: number) =>
    get(
      `/api/endpoints/${id(environmentId)}/docker/containers/json?all=1`,
      z.array(containerSchema),
      "list the environment's containers",
      "list the environment's containers",
    );

  async function containers(environmentId: number): Promise<ContainerSummary[]> {
    return (await listed(environmentId)).map((container) => {
      const project = container.Labels?.[COMPOSE_PROJECT_LABEL];
      const oneOff = container.Labels?.[COMPOSE_ONEOFF_LABEL] === "True";
      const service = oneOff ? undefined : container.Labels?.[COMPOSE_SERVICE_LABEL];
      const stack = container.Labels?.[SWARM_STACK_LABEL];
      const swarmService = container.Labels?.[SWARM_SERVICE_LABEL];
      const node = container.Labels?.[SWARM_NODE_LABEL];
      const ports = new Set<number>();
      const portSpecs = new Map<string, { port: number; protocol: "tcp" | "udp" }>();
      for (const port of container.Ports ?? []) {
        if (port.PublicPort !== undefined && port.PublicPort > 0) {
          ports.add(port.PublicPort);
          const proto = port.Type?.toLowerCase();
          if (proto === "tcp" || proto === "udp") {
            portSpecs.set(`${port.PublicPort}/${proto}`, {
              port: port.PublicPort,
              protocol: proto,
            });
          }
        }
      }
      const sortedSpecs = [...portSpecs.values()].sort(
        (a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol),
      );
      return {
        id: container.Id,
        ...(project !== undefined && { project }),
        ...(service !== undefined && { service }),
        ...(stack !== undefined &&
          swarmService !== undefined &&
          node !== undefined && { swarm: { stack, service: swarmService, node } }),
        ...nodeNameOf(container),
        ...(container.Image !== undefined && container.Image !== "" && { image: container.Image }),
        running: container.State === "running",
        publishedPorts: [...ports].sort((a, b) => a - b),
        ...(sortedSpecs.length > 0 ? { publishedPortSpecs: sortedSpecs } : {}),
      };
    });
  }

  /** Runs a command in a container through Docker's exec; its output stream and exit code. */
  async function exec(
    environmentId: number,
    containerId: string,
    input: {
      command: readonly string[];
      env: Readonly<Record<string, string>>;
      timeoutMs?: number;
      node: string | undefined;
    },
  ): Promise<{ exitCode: number; bytes: Uint8Array }> {
    const { node } = input;
    if (input.command.length === 0) {
      throw new OpsCrewError("INTERNAL", "A command to run in a container has a program.");
    }
    const env = Object.entries(input.env).map(([name, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new OpsCrewError("INTERNAL", "An exec's variable has an environment variable name.");
      }
      if (value !== "") redactor.addLiteral(value, name);
      return `${name}=${value}`;
    });
    const created = (await call({
      method: "POST",
      path: `${containerPath(environmentId, containerId)}/exec`,
      body: {
        AttachStdin: false,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Cmd: input.command,
        Env: env,
      },
      node,
      schema: execCreatedSchema,
      action: "run a command in the container",
      ...EXEC_ACCESS,
    })) as z.output<typeof execCreatedSchema>;
    const path = `/api/endpoints/${id(environmentId)}/docker/exec/${created.Id}`;
    // The answer is the command's output stream, which ends when it exits.
    const answer = (await send({
      method: "POST",
      path: `${path}/start`,
      body: { Detach: false, Tty: false },
      action: "run a command in the container",
      raw: true,
      node,
      timeoutMs: input.timeoutMs ?? EXEC_TIMEOUT_MS,
      ...EXEC_ACCESS,
    })) as PinnedResponse;
    // Docker may still show the exec running for a moment after its stream ended.
    for (let read = 0; read < EXEC_READS; read++) {
      if (read > 0) await sleep(EXEC_READ_PAUSE_MS);
      const state = (await call({
        method: "GET",
        path: `${path}/json`,
        node,
        schema: execStateSchema,
        action: "read how the command in the container ended",
        ...EXEC_ACCESS,
      })) as z.output<typeof execStateSchema>;
      if (!state.Running && state.ExitCode !== null) {
        return { exitCode: state.ExitCode, bytes: answer.bytes ?? new Uint8Array() };
      }
    }
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      "Docker did not say how a command OpsCrew ran in a container ended.",
      { hint: "Check the container in Portainer, then run the command again." },
    );
  }

  /** Removes a Swarm config or secret by name; `in-use` while a service still has it. */
  const removeSwarmObject = async (
    what: "config" | "secret",
    environmentId: number,
    name: string,
  ): Promise<"removed" | "absent" | "in-use"> => {
    const valid = SwarmConfigNameSchema.safeParse(name);
    if (!valid.success) {
      throw new OpsCrewError("INVALID_INPUT", `That is not a Swarm ${what} name.`);
    }
    try {
      const result = await call({
        method: "DELETE",
        path: `/api/endpoints/${id(environmentId)}/docker/${what}s/${encodeURIComponent(valid.data)}`,
        action: `remove the Swarm ${what} ${valid.data}`,
        access: `remove Swarm ${what}s on the environment`,
        notFound: "absent",
      });
      return result === "absent" ? "absent" : "removed";
    } catch (error) {
      // Docker answers 400 (swarmkit's InvalidArgument) for one a service uses; 409 too.
      if (
        error instanceof PortainerApiError &&
        (error.status === 400 || error.status === 409) &&
        /\bin use\b/i.test(error.message)
      ) {
        return "in-use";
      }
      throw error;
    }
  };

  return {
    pinned: target.pin !== undefined,
    async systemStatus() {
      // Portainer answers this one without authentication: the token is not sent.
      const status = (await call({
        method: "GET",
        path: "/api/system/status",
        schema: statusSchema,
        action: "report its version",
        auth: false,
      })) as z.output<typeof statusSchema>;
      return { version: status.Version };
    },
    async systemVersion() {
      const body = await get(
        "/api/system/version",
        versionSchema,
        "report its version",
        "read Portainer's version",
      );
      return {
        version: body.ServerVersion,
        ...(body.Dependencies?.ComposeVersion && {
          composeVersion: body.Dependencies.ComposeVersion,
        }),
        ...(body.Dependencies?.DockerVersion && { dockerVersion: body.Dependencies.DockerVersion }),
      };
    },
    async currentUser() {
      const user = await get("/api/users/me", userSchema, "tell which user the token belongs to");
      return {
        id: user.Id,
        username: user.Username,
        role: user.Role === 1 ? "admin" : "user",
      } satisfies PortainerUser;
    },
    listEnvironments: environments,
    dockerProxyTransport(environmentId, node) {
      const prefix = `/api/endpoints/${id(environmentId)}/docker`;
      const toNode = nodeHeader(node);
      return {
        async request(docker) {
          // The path stays below the environment's proxy: no relative segments.
          const route = docker.path.split("?", 1)[0] ?? "";
          if (!route.startsWith("/") || route.split("/").some((part) => /^\.\.?$/.test(part))) {
            throw new OpsCrewError(
              "INTERNAL",
              "A Docker API path starts with / and has no . or .. segment.",
            );
          }
          return stream({
            method: docker.method,
            path: `${prefix}${docker.path}`,
            headers: { ...docker.headers, ...toNode, "User-Agent": USER_AGENT, "X-API-Key": token },
            ...(docker.body !== undefined && { body: docker.body }),
            ...(docker.signal !== undefined && { signal: docker.signal }),
          }).catch((error: unknown) => {
            throw redactError(error, redactor);
          });
        },
      };
    },
    dockerInfo,
    async swarmInfo(environmentId) {
      const swarm = await get(
        `/api/endpoints/${id(environmentId)}/docker/swarm`,
        swarmSchema,
        "read the environment's Docker Swarm cluster information",
        "use the environment",
      );
      return { id: swarm.ID };
    },
    async swarmNodeName(environmentId, nodeId) {
      const nodes = await get(
        `/api/endpoints/${id(environmentId)}/docker/nodes`,
        z.array(swarmNodeSchema),
        "list the Docker Swarm's nodes",
        "use the environment",
      );
      const stop = (message: string, hint: string) =>
        new OpsCrewError(
          "PHASE_PRECONDITION",
          `${message} OpsCrew never guesses which node has it.`,
          {
            hint,
          },
        );
      const own = nodes.find((node) => node.ID === nodeId);
      const name = own?.Description?.Hostname;
      if (name === undefined || name === "") {
        throw stop(
          `Your app's data is on the Swarm node ${nodeId}, but the Docker Swarm in Portainer has no such node now.`,
          "Check the Swarm's nodes in Portainer (Swarm), and that its environment is the Swarm the app runs on.",
        );
      }
      // Another node may have its host name by now, and would answer for it.
      if (own?.Status?.State === "down") {
        throw stop(
          `Your app's data is on the Swarm node ${name} (${nodeId}), but that node is down.`,
          "Start the node, or Docker on it, then try again.",
        );
      }
      const reached = (await dockerInfo(environmentId)).swarmNodeId === nodeId;
      const environment = (await environments()).find((item) => item.id === environmentId);
      const unreachable = () =>
        stop(
          `Your app's data is on the Swarm node ${name} (${nodeId}), but your Portainer reaches another node only.`,
          `Connect Portainer's environment to ${name}, or to Portainer's agent as a global service on the Swarm, then try again.`,
        );
      // Only Portainer's agent (type 2) reaches more than one node.
      if (environment?.type !== AGENT_ENVIRONMENT) {
        if (!reached) throw unreachable();
        return name;
      }
      // The agents list the containers of their own nodes, and an agent the Swarm runs is one: a
      // namesake without any has no agent that could answer for this node.
      const list = await listed(environmentId);
      const answering = new Set([nodeId, ...list.map((item) => item.Labels?.[SWARM_NODE_LABEL])]);
      const alike = nodes.filter(
        (node) => node.Description?.Hostname === name && answering.has(node.ID),
      );
      if (alike.length > 1) {
        throw stop(
          `Your app's data is on the Swarm node ${nodeId}, but ${alike.length} nodes of your Docker Swarm have its host name, ${name}, and Portainer's agents tell nodes apart by that name.`,
          "Give each node a host name of its own, restart Docker and Portainer's agent on it, then try again.",
        );
      }
      // An agent on its own (not a service on the Swarm) answers for its own node, whatever the
      // call names; agents that know each other say which node each container is on.
      if (!reached && !list.some((item) => nodeNameOf(item).nodeName)) {
        throw unreachable();
      }
      return name;
    },
    async listSwarmServices(environmentId) {
      const list = await get(
        `/api/endpoints/${id(environmentId)}/docker/services`,
        z.array(swarmServiceSchema),
        "list the environment's Swarm services",
        "list the environment's containers",
      );
      return list.map((svc) => {
        const stack = svc.Spec?.Labels?.[SWARM_STACK_LABEL];
        const ports = new Set<number>();
        const portSpecs = new Map<string, { port: number; protocol: "tcp" | "udp" }>();
        for (const port of svc.Endpoint?.Ports ?? []) {
          if (port.PublishedPort !== undefined && port.PublishedPort > 0) {
            ports.add(port.PublishedPort);
            if (port.Protocol === "tcp" || port.Protocol === "udp") {
              portSpecs.set(`${port.PublishedPort}/${port.Protocol}`, {
                port: port.PublishedPort,
                protocol: port.Protocol,
              });
            }
          }
        }
        const configs = (svc.Spec?.TaskTemplate?.ContainerSpec?.Configs ?? []).flatMap((config) =>
          config.ConfigName === undefined ? [] : [config.ConfigName],
        );
        const secrets = (svc.Spec?.TaskTemplate?.ContainerSpec?.Secrets ?? []).flatMap((secret) =>
          secret.SecretName === undefined ? [] : [secret.SecretName],
        );
        const addonLabels = Object.keys(svc.Spec?.Labels ?? {})
          .filter((key) => key.startsWith("dev.opscrew.addon."))
          .map((key) => key.slice("dev.opscrew.addon.".length))
          .filter(Boolean)
          .sort();
        const image = svc.Spec?.TaskTemplate?.ContainerSpec?.Image;
        const previewOf = svc.Spec?.Labels?.[PREVIEW_LABEL];
        const replicas = svc.Spec?.Mode?.Replicated?.Replicas;
        const sortedSpecs = [...portSpecs.values()].sort(
          (a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol),
        );
        return {
          id: svc.ID,
          name: svc.Spec?.Name ?? svc.ID,
          ...(stack !== undefined && stack !== "" && { stack }),
          publishedPorts: [...ports].sort((a, b) => a - b),
          ...(sortedSpecs.length > 0 ? { publishedPortSpecs: sortedSpecs } : {}),
          configs: [...new Set(configs)].sort(),
          ...(secrets.length > 0 ? { secrets: [...new Set(secrets)].sort() } : {}),
          ...(addonLabels.length > 0 ? { addonLabels } : {}),
          ...(image !== undefined && image !== "" && { image }),
          ...(svc.CreatedAt !== undefined && { createdAt: svc.CreatedAt }),
          ...(replicas !== undefined && { replicas }),
          ...(previewOf !== undefined && previewOf !== "" && { previewOf }),
        };
      });
    },
    async swarmStackState(environmentId, stack, values) {
      for (const [name, value] of Object.entries(values)) {
        if (value !== "") redactor.addLiteral(value, name);
      }
      const filters = encodeURIComponent(
        JSON.stringify({ label: [`${SWARM_STACK_LABEL}=${stack}`] }),
      );
      const read = <S extends z.ZodType>(what: "services" | "tasks", schema: S) =>
        get(
          `/api/endpoints/${id(environmentId)}/docker/${what}?filters=${filters}`,
          z.array(schema),
          `read the Swarm ${what} of the app's stack`,
          "list the environment's containers",
        );
      const services = await read("services", stackServiceSchema);
      const tasks = await read("tasks", stackTaskSchema);
      return stackServices(services, tasks, values, redactor.redact);
    },
    async serviceLogs(environmentId, serviceId, options) {
      if (!Number.isSafeInteger(options.tail) || options.tail <= 0) {
        throw new OpsCrewError("INTERNAL", "The log tail is a positive whole number of lines.");
      }
      const since = options.since === undefined ? "" : `&since=${sinceValue(options.since)}`;
      const response = (await send({
        method: "GET",
        path: `${servicePath(environmentId, serviceId)}/logs?stdout=1&stderr=1&timestamps=1&tail=${options.tail}${since}`,
        action: "read the Swarm service's logs",
        raw: true,
        ...SERVICE_ACCESS,
      })) as PinnedResponse;
      if (response.bytes === undefined) {
        throw new OpsCrewError("INTERNAL", "The request function returned no body bytes.");
      }
      try {
        return serviceLogLines(response.bytes, redactor.redact);
      } catch (error) {
        // Docker's error frame may echo what the service printed.
        throw redactError(error, redactor);
      }
    },
    async listSwarmConfigs(environmentId) {
      const list = await get(
        `/api/endpoints/${id(environmentId)}/docker/configs`,
        z.array(swarmConfigSchema),
        "list the environment's Swarm configs",
        "list the environment's Swarm configs",
      );
      return list
        .filter((config) => config.Spec.Name.startsWith("opscrew-"))
        .map((config) => {
          const app = config.Spec.Labels?.[OPSCREW_APP_LABEL];
          return {
            name: config.Spec.Name,
            sha256: sha256Hex(Buffer.from(config.Spec.Data ?? "", "base64")),
            ...(app !== undefined && { app }),
          };
        });
    },
    async createSwarmConfig(environmentId, input) {
      await call({
        method: "POST",
        path: `/api/endpoints/${id(environmentId)}/docker/configs/create`,
        body: {
          Name: input.name,
          Labels: { [OPSCREW_APP_LABEL]: input.app },
          Data: Buffer.from(input.content, "utf8").toString("base64"),
        },
        action: `create the Swarm config ${input.name}`,
        access: "create Swarm configs on the environment",
      });
    },
    removeSwarmConfig: (environmentId, name) => removeSwarmObject("config", environmentId, name),
    async listSwarmAddonSecrets(environmentId) {
      const list = await get(
        `/api/endpoints/${id(environmentId)}/docker/secrets`,
        z.array(swarmConfigSchema),
        "list the environment's Swarm secrets",
        "list the environment's Swarm secrets",
      );
      return list.flatMap(({ Spec: { Name: name, Labels: labels } }) => {
        const addon = labels?.[SWARM_ADDON_SECRET_LABEL];
        return addon === undefined ? [] : [{ name, addon }];
      });
    },
    async createSwarmAddonSecret(environmentId, input) {
      const data = Buffer.from(input.value, "utf8").toString("base64");
      redactor.addLiteral(input.value, input.name);
      redactor.addLiteral(data, input.name);
      await call({
        method: "POST",
        path: `/api/endpoints/${id(environmentId)}/docker/secrets/create`,
        body: { Name: input.name, Labels: { [SWARM_ADDON_SECRET_LABEL]: input.addon }, Data: data },
        action: `create the Swarm secret ${input.name}`,
        access: "create Swarm secrets on the environment",
      });
    },
    removeSwarmSecret: (environmentId, name) => removeSwarmObject("secret", environmentId, name),
    listContainers: containers,
    async containerLogs(environmentId, containerId, options) {
      if (!Number.isSafeInteger(options.tail) || options.tail <= 0) {
        throw new OpsCrewError("INTERNAL", "The log tail is a positive whole number of lines.");
      }
      const since = options.since === undefined ? "" : `&since=${sinceValue(options.since)}`;
      const response = (await send({
        method: "GET",
        path: `${containerPath(environmentId, containerId)}/logs?stdout=1&stderr=1&timestamps=1&tail=${options.tail}${since}`,
        action: "read the container's logs",
        raw: true,
        node: options.node,
        ...CONTAINER_ACCESS,
      })) as PinnedResponse;
      if (response.bytes === undefined) {
        throw new OpsCrewError("INTERNAL", "The request function returned no body bytes.");
      }
      try {
        return logLines(response.bytes, redactor.redact);
      } catch (error) {
        // Docker's error frame may echo what the container printed.
        throw redactError(error, redactor);
      }
    },
    async containerStats(environmentId, containerId, node) {
      const stats = (await call({
        method: "GET",
        path: `${containerPath(environmentId, containerId)}/stats?stream=false`,
        schema: dockerStatsSchema,
        node,
        action: "read the container's CPU and memory",
        ...CONTAINER_ACCESS,
      })) as z.output<typeof dockerStatsSchema>;
      return containerFigures(stats);
    },
    async containerInspect(environmentId, containerId, node) {
      const details = (await call({
        method: "GET",
        path: `${containerPath(environmentId, containerId)}/json`,
        schema: inspectSchema,
        node,
        action: "inspect the container",
        ...CONTAINER_ACCESS,
      })) as z.output<typeof inspectSchema>;
      const memory = details.HostConfig?.Memory ?? 0;
      return {
        restartCount: details.RestartCount,
        startedAt: details.State.StartedAt,
        ...(memory > 0 && { memoryLimitBytes: memory }),
        ...(details.Config?.Cmd ? { command: details.Config.Cmd } : {}),
        ...(details.Config?.Entrypoint ? { entrypoint: details.Config.Entrypoint } : {}),
        ...(details.State.Status === undefined ? {} : { state: details.State.Status }),
        ...(details.State.Health?.Status === undefined
          ? {}
          : { health: details.State.Health.Status }),
      };
    },
    async networkInspect(environmentId, name, node) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(name)) {
        throw new OpsCrewError("INTERNAL", "A network name is letters, digits, '_', '.' and '-'.");
      }
      const details = await call({
        method: "GET",
        path: `/api/endpoints/${id(environmentId)}/docker/networks/${name}`,
        schema: networkSchema,
        node,
        action: `inspect the network ${name}`,
        access: "use the environment",
        notFound: "absent",
      });
      if (details === "absent" || details === undefined) return undefined;
      return {
        name: details.Name,
        internal: details.Internal,
        // The overlay driver looks only for the option's name.
        ...(Object.hasOwn(details.Options ?? {}, "encrypted") ? { encrypted: true } : {}),
      };
    },
    async containerExec(environmentId, containerId, input) {
      // Its output is dropped: it can quote a value.
      return (await exec(environmentId, containerId, input)).exitCode;
    },
    async containerExecOutput(environmentId, containerId, input) {
      const { exitCode, bytes } = await exec(environmentId, containerId, { ...input, env: {} });
      return { exitCode, output: redactor.redact(execOutput(bytes)) };
    },
    async listVolumes(environmentId) {
      // Every volume (not only labelled ones): a volume named like OpsCrew's without the app's
      // project label must be seen, so a teardown never deletes it.
      const body = await get(
        `/api/endpoints/${id(environmentId)}/docker/volumes`,
        volumesSchema,
        "list the environment's volumes",
        "list the environment's volumes",
      );
      return (body.Volumes ?? []).map((volume) => {
        // A Swarm stack's volume carries its stack's name instead of a Compose project.
        const project =
          volume.Labels?.[COMPOSE_PROJECT_LABEL] ?? volume.Labels?.[SWARM_STACK_LABEL];
        const previewOf = volume.Labels?.[PREVIEW_LABEL];
        return {
          name: volume.Name,
          ...(project !== undefined && { project }),
          ...(previewOf !== undefined && previewOf !== "" && { previewOf }),
          ...nodeNameOf(volume),
        };
      });
    },
    async createStackVolume(environmentId, input) {
      const name = VolumeNameSchema.safeParse(input.name);
      if (!name.success) {
        throw new OpsCrewError("INVALID_INPUT", "That is not a Docker volume name.");
      }
      await call({
        method: "POST",
        path: `/api/endpoints/${id(environmentId)}/docker/volumes/create`,
        body: { Name: name.data, Labels: { [SWARM_STACK_LABEL]: input.stack } },
        node: input.node,
        action: `create the volume ${name.data}`,
        access: "create the app's volumes",
      });
    },
    async removeVolume(environmentId, name, node) {
      const valid = VolumeNameSchema.safeParse(name);
      if (!valid.success) {
        throw new OpsCrewError("INVALID_INPUT", "That is not a Docker volume name.");
      }
      const result = await call({
        method: "DELETE",
        path: `/api/endpoints/${id(environmentId)}/docker/volumes/${encodeURIComponent(valid.data)}`,
        node,
        action: `delete the volume ${valid.data}`,
        access: "delete the app's volumes",
        notFound: "absent",
      });
      return result === "absent" ? "absent" : "removed";
    },
    async listEnvironmentRegistries(environmentId) {
      const what = "list the registries usable on the environment";
      const list = await get(
        `/api/endpoints/${id(environmentId)}/registries`,
        z.array(registrySchema),
        what,
        what,
      );
      return list.map(toRegistrySummary);
    },
    async listRegistries() {
      const list = await get(
        "/api/registries",
        z.array(registrySchema),
        "list its registries",
        REGISTRY_ACCESS,
      );
      return list.map((registry) => ({
        ...toRegistrySummary(registry),
        environments: Object.keys(registry.RegistryAccesses ?? {})
          .map(Number)
          .filter((key) => Number.isSafeInteger(key) && key > 0)
          .sort((a, b) => a - b),
      }));
    },
    async createRegistry(input) {
      const body = (await call({
        method: "POST",
        path: "/api/registries",
        body: {
          Name: input.name,
          Type: 3,
          URL: input.url,
          BaseURL: "",
          Authentication: true,
          Username: input.username,
          Password: input.password,
        },
        schema: z.object({ Id: idSchema }),
        action: `add the registry entry ${input.name}`,
        access: REGISTRY_ACCESS,
      })) as { Id: number };
      return { id: body.Id };
    },
    async updateRegistry(registryId, input) {
      await call({
        method: "PUT",
        path: `/api/registries/${id(registryId)}`,
        body: {
          Name: input.name,
          URL: input.url,
          Authentication: true,
          Username: input.username,
          Password: input.password,
        },
        action: `replace the token of the registry entry ${input.name}`,
        access: REGISTRY_ACCESS,
      });
    },
    async grantRegistry(environmentId, registryId, userId) {
      await call({
        method: "PUT",
        path: `/api/endpoints/${id(environmentId)}/registries/${id(registryId)}`,
        body: {
          UserAccessPolicies: { [String(id(userId))]: { RoleId: 0 } },
          TeamAccessPolicies: {},
          Namespaces: [],
        },
        action: "let the user use the registry entry on the environment",
        access: REGISTRY_ACCESS,
      });
    },
    async removeRegistry(registryId) {
      const result = await call({
        method: "DELETE",
        path: `/api/registries/${id(registryId)}`,
        action: "remove the registry entry",
        access: REGISTRY_ACCESS,
        notFound: "absent",
      });
      return result === "absent" ? "absent" : "removed";
    },
    async listStacks(environmentId) {
      const wanted = id(environmentId);
      // Without Portainer's own filter: asked for an environment, it leaves out each Swarm stack
      // (`filterStacks` in its `stack_list.go`, 2.45.2), which it lists by its Swarm's ID only.
      const list = await get("/api/stacks", z.array(z.unknown()), "list its stacks", STACK_ACCESS);
      const out: StackDetails[] = [];
      for (const item of list) {
        // Only the shape of stacks OpsCrew may touch matters; others are skipped, never failed on.
        const parsed = stackSchema.safeParse(item);
        if (parsed.success && (parsed.data.environmentId ?? wanted) === wanted) {
          out.push(parsed.data);
        }
      }
      return out;
    },
    async getStack(stackId) {
      const result = await call({
        method: "GET",
        path: `/api/stacks/${id(stackId)}`,
        schema: stackSchema,
        action: "show the stack",
        access: STACK_ACCESS,
        notFound: "absent",
      });
      return result === "absent" ? undefined : (result as StackDetails);
    },
    async getStackFile(stackId) {
      const body = await get(
        `/api/stacks/${id(stackId)}/file`,
        z.object({ StackFileContent: z.string() }),
        "show the stack's file",
        STACK_ACCESS,
      );
      return body.StackFileContent;
    },
    createGitStack(environmentId, input) {
      return stackBody(
        "POST",
        `/api/stacks/create/standalone/repository?endpointId=${id(environmentId)}`,
        {
          Name: input.name,
          RepositoryURL: input.repositoryUrl,
          RepositoryReferenceName: input.referenceName,
          ComposeFile: input.composeFile,
          AdditionalFiles: [],
          ...gitAuthentication(input.authentication),
          AutoUpdate: { Webhook: input.webhookId, ForcePullImage: false },
          Env: input.env.map(pair),
          TLSSkipVerify: false,
          FromAppTemplate: false,
        },
        `create the stack ${input.name}`,
      );
    },
    async createSwarmGitStack(environmentId, swarmId, input) {
      const trimmedSwarm = swarmId.trim();
      if (trimmedSwarm === "") {
        throw new OpsCrewError("INVALID_INPUT", "A Swarm stack requires a non-empty Swarm ID.");
      }
      return stackBody(
        "POST",
        `/api/stacks/create/swarm/repository?endpointId=${id(environmentId)}`,
        {
          Name: input.name,
          SwarmID: trimmedSwarm,
          RepositoryURL: input.repositoryUrl,
          RepositoryReferenceName: input.referenceName,
          ComposeFile: input.composeFile,
          AdditionalFiles: [],
          ...gitAuthentication(input.authentication),
          AutoUpdate: { Webhook: input.webhookId, ForcePullImage: false },
          Env: input.env.map(pair),
          TLSSkipVerify: false,
          FromAppTemplate: false,
        },
        `create the Swarm stack ${input.name}`,
      );
    },
    updateGitStack(stackId, environmentId, input) {
      return stackBody(
        "POST",
        `/api/stacks/${id(stackId)}/git?endpointId=${id(environmentId)}`,
        {
          AutoUpdate: { Webhook: input.webhookId, ForcePullImage: false },
          Env: input.env.map(pair),
          Prune: input.prune === true,
          ConfigFilePath: input.composeFile,
          AdditionalFiles: [],
          RepositoryURL: input.repositoryUrl,
          RepositoryReferenceName: input.referenceName,
          ...gitAuthentication(input.authentication),
          TLSSkipVerify: false,
        },
        "save the stack's Git settings",
      );
    },
    redeployGitStack(stackId, environmentId, input) {
      return stackBody(
        "PUT",
        `/api/stacks/${id(stackId)}/git/redeploy?endpointId=${id(environmentId)}`,
        {
          RepositoryReferenceName: input.referenceName,
          ...gitAuthentication(input.authentication),
          Env: input.env.map(pair),
          Prune: input.prune === true,
          PullImage: false,
        },
        "redeploy the stack from its branch",
      );
    },
    createStringStack(environmentId, input) {
      return stackBody(
        "POST",
        `/api/stacks/create/standalone/string?endpointId=${id(environmentId)}`,
        {
          Name: input.name,
          StackFileContent: input.compose,
          Env: input.env.map(pair),
          FromAppTemplate: false,
        },
        `create the stack ${input.name}`,
      );
    },
    async createSwarmStringStack(environmentId, swarmId, input) {
      const trimmedSwarm = swarmId.trim();
      if (trimmedSwarm === "") {
        throw new OpsCrewError("INVALID_INPUT", "A Swarm stack requires a non-empty Swarm ID.");
      }
      return stackBody(
        "POST",
        `/api/stacks/create/swarm/string?endpointId=${id(environmentId)}`,
        {
          Name: input.name,
          SwarmID: trimmedSwarm,
          StackFileContent: input.compose,
          Env: input.env.map(pair),
          FromAppTemplate: false,
        },
        `create the Swarm stack ${input.name}`,
      );
    },
    async updateStringStack(stackId, environmentId, input) {
      const keep = input.keepEnv ?? [];
      const kept =
        keep.length === 0
          ? []
          : ((
              await get(
                `/api/stacks/${id(stackId)}`,
                rawStackSchema,
                "read the stack",
                STACK_ACCESS,
              )
            ).Env ?? []);
      const keptEnv = keep.map((name) => {
        const value = kept.find((entry) => entry.name === name)?.value;
        if (typeof value !== "string" || value === "") {
          throw new OpsCrewError(
            "PHASE_PRECONDITION",
            `The stack in Portainer has no value for ${name} any more, so nothing was deployed.`,
          );
        }
        redactor.addLiteral(value, name);
        return { name, value };
      });
      return stackBody(
        "PUT",
        `/api/stacks/${id(stackId)}?endpointId=${id(environmentId)}`,
        {
          StackFileContent: input.compose,
          Env: [...input.env, ...keptEnv].map(pair),
          Prune: input.prune === true,
          PullImage: false,
        },
        "update the stack",
      );
    },
    startStack(stackId, environmentId) {
      return stackBody(
        "POST",
        `/api/stacks/${id(stackId)}/start?endpointId=${id(environmentId)}`,
        undefined,
        "start the stack",
        STACK_RUN_TIMEOUT_MS,
      );
    },
    async stopStack(stackId, environmentId) {
      await call({
        method: "POST",
        path: `/api/stacks/${id(stackId)}/stop?endpointId=${id(environmentId)}`,
        action: "stop the stack",
        timeoutMs: STACK_RUN_TIMEOUT_MS,
        access: STACK_ACCESS,
      });
    },
    async removeStack(stackId, environmentId) {
      const result = await call({
        method: "DELETE",
        path: `/api/stacks/${id(stackId)}?endpointId=${id(environmentId)}`,
        action: "remove the stack",
        access: STACK_ACCESS,
        notFound: "absent",
      });
      return result === "absent" ? "absent" : "removed";
    },
    registerSecret(value, label) {
      redactor.addLiteral(value, label);
    },
    redact: (text) => redactor.redact(text),
  };
}

const STACK_ACCESS = "manage stacks on the environment";
/** Docker's two log answers: framed (no TTY) and raw (TTY). */
const DOCKER_STREAM_TYPES =
  "application/vnd.docker.multiplexed-stream, application/vnd.docker.raw-stream";
/** A 403 on a container read (spike result 7: CE gives a standard user only its own stacks). */
const CONTAINER_ACCESS = {
  access:
    "read this container; a standard user's token sees only the containers of that user's own stacks",
  forbiddenHint:
    "Use an administrator's access token, or the token of the user who deployed the app's stack, as PORTAINER_API_KEY, then try again.",
};

/** A 403 on a Swarm service log read: the same stack ownership rule as {@link CONTAINER_ACCESS}. */
const SERVICE_ACCESS = {
  access:
    "read this Swarm service; a standard user's token sees only the services of that user's own stacks",
  forbiddenHint: CONTAINER_ACCESS.forbiddenHint,
};

/** A 403 on an exec: the same rule as {@link CONTAINER_ACCESS}. */
const EXEC_ACCESS = {
  access:
    "run a command in this container; a standard user's token reaches only the containers of that user's own stacks",
  forbiddenHint: CONTAINER_ACCESS.forbiddenHint,
};
/** How many times an exec's end is read before OpsCrew gives up on it. */
const EXEC_READS = 5;
/** The pause between two reads of how an exec ended. */
const EXEC_READ_PAUSE_MS = 200;
/** How long a command run in a container may take, as on this computer. */
const EXEC_TIMEOUT_MS = 2 * 60_000;
/**
 * How long Portainer may take to start or stop a stack: it answers only once Compose is done, which
 * waits for each container to stop (its grace period), or for the databases to be healthy and their
 * snapshot before the release.
 */
const STACK_RUN_TIMEOUT_MS = 10 * 60_000;

/** Path segment for an id: a positive integer, never text from elsewhere. */
function id(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new OpsCrewError("INTERNAL", "Portainer ids are positive whole numbers.");
  }
  return value;
}

/** Portainer's type of an environment its agent answers for. */
const AGENT_ENVIRONMENT = 2;

/**
 * The header that sends a call to the Swarm node `node`: Portainer passes it on, its agents forward
 * the call to that node's, and Docker itself ignores it.
 */
function nodeHeader(node: string | undefined): Record<string, string> {
  if (node === undefined) return {};
  if (!/^[\x21-\x7e]{1,255}$/.test(node)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The Swarm node's host name has characters other than letters, digits, dots and dashes, so OpsCrew can't name it to Portainer.",
      { hint: "Give the node a plain host name, restart Docker on it, then try again." },
    );
  }
  return { "X-PortainerAgent-Target": node };
}

/** `/api/endpoints/{id}/docker/containers/{container}` for a checked id or name. */
function containerPath(environmentId: number, containerId: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(containerId)) {
    throw new OpsCrewError("INTERNAL", "A container id is letters, digits, '_', '.' and '-'.");
  }
  return `/api/endpoints/${id(environmentId)}/docker/containers/${containerId}`;
}

/** `/api/endpoints/{id}/docker/services/{service}` for a checked Swarm service id or name. */
function servicePath(environmentId: number, serviceId: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(serviceId)) {
    throw new OpsCrewError("INTERNAL", "A Swarm service id is letters, digits, '_', '.' and '-'.");
  }
  return `/api/endpoints/${id(environmentId)}/docker/services/${serviceId}`;
}

/** Docker's `since`: whole Unix seconds, or `<seconds>.<nanoseconds>` (see `sinceAfter`). */
function sinceValue(since: number | string): string {
  const text = String(since);
  if (
    (typeof since === "number" && (!Number.isSafeInteger(since) || since < 0)) ||
    !/^\d{1,12}(\.\d{1,9})?$/.test(text)
  ) {
    throw new OpsCrewError(
      "INTERNAL",
      "The log since is whole Unix seconds or <seconds>.<nanoseconds>.",
    );
  }
  return text;
}

function pair(entry: EnvPair): { name: string; value: string } {
  return { name: entry.name, value: entry.value };
}

function gitAuthentication(auth: GitStackInput["authentication"]) {
  return auth === undefined
    ? { RepositoryAuthentication: false }
    : {
        RepositoryAuthentication: true,
        RepositoryUsername: auth.username,
        RepositoryPassword: auth.password,
      };
}

/**
 * A failed request's error with the token and registered secrets masked: a new error when
 * masking changes its text, else the error itself. A changed certificate is passed on as it is
 * (its text is fixed and its two fingerprints), so callers can still tell it apart.
 */
function redactError(error: unknown, redactor: Redactor): unknown {
  if (!(error instanceof OpsCrewError) || error instanceof PortainerCertificateError) return error;
  const message = redactor.redact(error.message);
  const hint = error.hint === undefined ? undefined : redactor.redact(error.hint);
  if (message === error.message && hint === error.hint) return error;
  if (error instanceof PortainerNoAnswerError) {
    return new PortainerNoAnswerError(message, hint ?? "");
  }
  return new OpsCrewError(error.code, message, hint === undefined ? undefined : { hint });
}

function apiError(
  status: number,
  body: string,
  {
    action,
    access,
    forbiddenHint,
    node,
  }: { action: string; access?: string; forbiddenHint?: string; node?: string | undefined },
  redactor: Redactor,
): PortainerApiError {
  let detail = "";
  try {
    const parsed = errorBodySchema.safeParse(JSON.parse(body));
    if (parsed.success) {
      detail = [parsed.data.message, parsed.data.details]
        .filter((part): part is string => typeof part === "string" && part.trim() !== "")
        .join(": ");
    }
  } catch {
    // Not JSON: the status alone is reported.
  }
  // Portainer's messages may echo what it was sent (a Git URL, a compose error): redact them,
  // before the cut, so a cut can never split a secret.
  const safe = redactor.redact(detail.replace(/\s+/g, " ").trim()).slice(0, 400);
  const suffix = safe === "" ? "" : `: ${safe}`;
  if (status === 401) {
    return new PortainerApiError(
      "CREDENTIALS_INVALID",
      status,
      `Portainer rejected the access token (PORTAINER_API_KEY) when asked to ${action}${suffix}.`,
      TOKEN_HINT,
    );
  }
  if (status === 403) {
    return new PortainerApiError(
      "PROVIDER_ERROR",
      status,
      `Portainer refused to ${action}: the token's user may not ${access ?? "do this"} (HTTP 403)${suffix}.`,
      forbiddenHint ??
        (access?.includes("administrators")
          ? "Use an administrator's access token, or follow the steps OpsCrew shows for a limited token."
          : "In Portainer, give the token's user access to the environment (Environments → the environment → Manage access) or use an administrator's token, then try again."),
    );
  }
  if (status === 409) {
    return new PortainerApiError(
      "PROVIDER_ERROR",
      status,
      `Portainer refused to ${action} because it conflicts with something that exists${suffix}.`,
      "Look in Portainer for the stack or entry with that name; OpsCrew never changes what it did not create. Choose another app name or remove the other one yourself.",
    );
  }
  return new PortainerApiError(
    "PROVIDER_ERROR",
    status,
    `Portainer could not ${action} (HTTP ${status})${suffix}.`,
    status >= 500 && node !== undefined && /\bagent\b/i.test(safe)
      ? `Portainer's agent on the node ${node} doesn't answer: check in Portainer that the node is up and that the agent runs on it, then try again.`
      : status >= 500
        ? "Check Portainer's logs and that the environment is up, then try again."
        : "Check the request in Portainer and try again; if it keeps failing, please report it to OpsCrew.",
  );
}

// --- Response schemas: unknown keys are dropped, secrets are dropped in the transforms ----------

const idSchema = z.int().positive();
const errorBodySchema = z.object({
  message: z.string().optional(),
  details: z.string().optional(),
});
const statusSchema = z.object({ Version: z.string().min(1) });
const versionSchema = z.object({
  ServerVersion: z.string().min(1),
  Dependencies: z
    .object({ ComposeVersion: z.string().optional(), DockerVersion: z.string().optional() })
    .nullable()
    .optional(),
});
const userSchema = z.object({ Id: idSchema, Username: z.string(), Role: z.int() });
const endpointSchema = z.object({
  Id: idSchema,
  Name: z.string(),
  Type: z.int(),
  Status: z.int().optional(),
  Snapshots: z
    .array(z.object({ Swarm: z.boolean().optional() }))
    .nullable()
    .optional(),
});
const dockerInfoSchema = z.object({
  Architecture: z.string().optional(),
  ServerVersion: z.string().optional(),
  Swarm: z
    .object({
      LocalNodeState: z.string().optional(),
      ControlAvailable: z.boolean().optional(),
      NodeID: z.string().optional(),
      Nodes: z.int().nonnegative().optional(),
      Managers: z.int().nonnegative().optional(),
      Cluster: z.object({ ID: z.string().optional() }).nullable().optional(),
    })
    .nullable()
    .optional(),
  NCPU: z.int().positive().optional(),
  MemTotal: z.int().positive().optional(),
});
const swarmSchema = z.object({ ID: z.string().min(1) });
const labelsSchema = z.record(z.string(), z.string()).nullable().optional();
const swarmConfigSchema = z.object({
  Spec: z.object({ Name: z.string().min(1), Labels: labelsSchema, Data: z.string().optional() }),
});
const swarmServiceSchema = z.object({
  ID: z.string().min(1),
  CreatedAt: z.string().optional(),
  Spec: z
    .object({
      Name: z.string().optional(),
      Labels: labelsSchema,
      Mode: z
        .object({
          Replicated: z
            .object({ Replicas: z.int().nonnegative().optional() })
            .nullable()
            .optional(),
        })
        .nullable()
        .optional(),
      TaskTemplate: z
        .object({
          ContainerSpec: z
            .object({
              Image: z.string().optional(),
              Configs: z
                .array(z.object({ ConfigName: z.string().optional() }))
                .nullable()
                .optional(),
              Secrets: z
                .array(z.object({ SecretName: z.string().optional() }))
                .nullable()
                .optional(),
            })
            .nullable()
            .optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  Endpoint: z
    .object({
      Ports: z
        .array(
          z.object({
            PublishedPort: z.int().optional(),
            Protocol: z.enum(["tcp", "udp"]).optional(),
          }),
        )
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});
/** A node of `GET /docker/nodes`. */
const swarmNodeSchema = z.object({
  ID: z.string(),
  Description: z.object({ Hostname: z.string().optional() }).optional(),
  Status: z.object({ State: z.string().optional() }).optional(),
});
/** What Portainer's agent adds to each item of a list: the node that one is on. */
const onNodeSchema = z
  .object({ Agent: z.object({ NodeName: z.string().optional() }).nullable().optional() })
  .nullable()
  .optional();
/** {@link ContainerSummary.nodeName} of an item of such a list. */
function nodeNameOf(item: { Portainer?: z.output<typeof onNodeSchema> }): { nodeName?: string } {
  const nodeName = item.Portainer?.Agent?.NodeName;
  return nodeName === undefined || nodeName === "" ? {} : { nodeName };
}
const containerSchema = z.object({
  Image: z.string().optional(),
  Id: z.string().min(1),
  Labels: labelsSchema,
  Portainer: onNodeSchema,
  State: z.string().optional(),
  Ports: z
    .array(z.object({ PublicPort: z.int().optional(), Type: z.string().optional() }))
    .nullable()
    .optional(),
});
/** The fields of `…/containers/{id}/json` OpsCrew reads; the rest (`Config.Env`) is stripped here. */
const inspectSchema = z.object({
  RestartCount: z.int().nonnegative(),
  State: z.object({
    StartedAt: z.string(),
    Status: z.string().optional(),
    Health: z.object({ Status: z.string() }).nullish(),
  }),
  HostConfig: z.object({ Memory: z.int().nonnegative().optional() }).optional(),
  Config: z
    .object({
      Cmd: z.array(z.string()).nullish(),
      Entrypoint: z.array(z.string()).nullish(),
    })
    .optional(),
});
const networkSchema = z.object({
  Name: z.string(),
  Internal: z.boolean(),
  Options: z.record(z.string(), z.string()).nullish(),
});
const execCreatedSchema = z.object({ Id: z.string().regex(/^[0-9a-f]{64}$/) });
const execStateSchema = z.object({ Running: z.boolean(), ExitCode: z.int().nullable() });
const volumesSchema = z.object({
  Volumes: z
    .array(z.object({ Name: z.string(), Labels: labelsSchema, Portainer: onNodeSchema }))
    .nullable()
    .optional(),
});
const registrySchema = z.object({
  Id: idSchema,
  Name: z.string(),
  URL: z.string(),
  Type: z.int().optional(),
  RegistryAccesses: z.record(z.string(), z.unknown()).nullable().optional(),
});

function toRegistrySummary(registry: z.output<typeof registrySchema>): RegistrySummary {
  return {
    id: registry.Id,
    name: registry.Name,
    url: registry.URL,
    ...(registry.Type !== undefined && { type: registry.Type }),
  };
}

/** A Git URL without a login, query or fragment (a user may have put a token in it). */
function safeGitUrl(text: string | undefined): string | undefined {
  if (text === undefined || text === "") return undefined;
  try {
    const url = new URL(text);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "(not a URL)";
  }
}

/** A stack as Portainer returns it, values and webhook id included (they never leave the parse). */
const rawStackSchema = z.object({
  Id: idSchema,
  Name: z.string(),
  Type: z.int().optional(),
  EndpointId: z.int().nonnegative().optional(),
  Status: z.int().optional(),
  Env: z
    .array(z.object({ name: z.string(), value: z.string().optional() }))
    .nullable()
    .optional(),
  AutoUpdate: z
    .object({
      Webhook: z.string().optional(),
      Interval: z.string().optional(),
      ForceUpdate: z.boolean().optional(),
      ForcePullImage: z.boolean().optional(),
    })
    .nullable()
    .optional(),
  GitConfig: z
    .object({
      URL: z.string().optional(),
      ReferenceName: z.string().optional(),
      ConfigFilePath: z.string().optional(),
      Authentication: z.unknown().optional(),
    })
    .nullable()
    .optional(),
  DeploymentStatus: z
    .array(
      z.object({
        Status: z.int(),
        Message: z.string().optional(),
        Time: z.number().optional(),
      }),
    )
    .nullable()
    .optional(),
});

/**
 * A stack as OpsCrew keeps it. Portainer returns `Env` values and the webhook id in plain text
 * (research R7): with a value key they become keyed fingerprints here, and are dropped either way.
 */
function stackSchemaFor(valueKey: Uint8Array | undefined) {
  return rawStackSchema.transform((stack): StackDetails => toStackDetails(stack, valueKey));
}

function toStackDetails(
  stack: z.output<typeof rawStackSchema>,
  valueKey: Uint8Array | undefined,
): StackDetails {
  const git = stack.GitConfig;
  const auto = stack.AutoUpdate;
  const url = safeGitUrl(git?.URL);
  const env = stack.Env ?? [];
  let envFingerprints: Record<string, string> | undefined;
  if (valueKey !== undefined) {
    envFingerprints = {};
    for (const entry of env) {
      if (typeof entry.value === "string") {
        envFingerprints[entry.name] = fingerprint(valueKey, entry.name, entry.value);
      }
    }
  }
  const webhook =
    typeof auto?.Webhook === "string" && auto.Webhook !== "" ? auto.Webhook : undefined;
  return {
    id: stack.Id,
    name: stack.Name,
    ...(stack.Type !== undefined && { type: stack.Type }),
    ...(stack.EndpointId !== undefined &&
      stack.EndpointId > 0 && { environmentId: stack.EndpointId }),
    ...(stack.Status !== undefined && { status: stack.Status }),
    deploymentStatus: (stack.DeploymentStatus ?? []).map((entry) => ({
      status: entry.Status,
      ...(entry.Message !== undefined && entry.Message !== "" && { message: entry.Message }),
      ...(typeof entry.Time === "number" && Number.isFinite(entry.Time) && { time: entry.Time }),
    })),
    envKeys: [...new Set(env.map((entry) => entry.name))].sort(),
    ...(envFingerprints !== undefined && { envFingerprints }),
    ...(auto !== null &&
      auto !== undefined && {
        autoUpdate: {
          webhook: webhook !== undefined,
          forcePullImage: auto.ForcePullImage === true,
          forceUpdate: auto.ForceUpdate === true,
          ...(auto.Interval !== undefined && auto.Interval !== "" && { interval: auto.Interval }),
          ...(valueKey !== undefined &&
            webhook !== undefined && {
              webhookFingerprint: fingerprint(valueKey, WEBHOOK_FINGERPRINT_NAME, webhook),
            }),
        },
      }),
    ...(git !== null &&
      git !== undefined && {
        gitConfig: {
          ...(url !== undefined && { url }),
          ...(git.ReferenceName !== undefined && { referenceName: git.ReferenceName }),
          ...(git.ConfigFilePath !== undefined && { configFilePath: git.ConfigFilePath }),
          authenticated: git.Authentication !== null && git.Authentication !== undefined,
        },
      }),
  };
}
