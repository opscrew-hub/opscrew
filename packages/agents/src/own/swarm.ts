import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type HostFacts,
  type SwarmConfigFile,
  type SwarmHostFacts,
  type SwarmNetwork,
  type SwarmPublishedPort,
  type SwarmServiceUse,
  type SwarmServiceVersion,
  swarmServiceVersions,
  swarmStackName,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import {
  listText,
  OpsCrewError,
  type ProjectPaths,
  toPosixRelative,
  writeFileAtomic,
} from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import {
  COMPANION_FOLDERS_SERVICE,
  isOwnSwarmPlan,
  type KeptServiceImage,
  keptServiceImage,
  oldCompanions,
  type RenderedSwarmStack,
  type RuntimeContext,
  renderSwarmStack,
  type ServiceImageChanges,
  SWARM_NEW_COMPANION,
  SWARM_RELEASE_SERVICE,
  serviceImageChanges,
  serviceImagesOf,
  swarmAppVariable,
  swarmChecksHealthPath,
  swarmOneShots,
  swarmOverlayEncrypted,
  swarmStackEnvKeys,
  withServiceImages,
} from "@opscrew/iac-templates";
import {
  allPublicPortsOf,
  companionsOf,
  type DeployPlan,
  onGitHub,
  webProcessOf,
} from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { requireSwarmStack } from "../portainer/swarm";
import { planFile } from "../runners/words";
import { keptImageText } from "../shared/files";

export { isOwnSwarmPlan };

/**
 * `.opscrew/own-swarm.json`: the Swarm cluster and manager node that keeps the app's data,
 * recorded on the first deploy (local only, never committed, no secrets; ADR 0045).
 */
export const OwnSwarmPinSchema = z.strictObject({
  /** Swarm cluster ID (`docker info` → `Swarm.Cluster.ID`). */
  clusterId: z.string().min(1).max(128),
  /** Swarm node ID (`docker info` → `Swarm.NodeID`): 25 lower-case letters and digits. */
  dataNodeId: z.string().regex(/^[a-z0-9]{25}$/),
  /** The app's image the last approved deploy named; absent in a record of an earlier OpsCrew. */
  image: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/)
    .optional(),
  /** Set while a deploy's first stages run, so one cut there is told from a finished one (#619). */
  unfinished: z.literal(true).optional(),
});
export type OwnSwarmPin = z.output<typeof OwnSwarmPinSchema>;

/** Path to `.opscrew/own-swarm.json` inside the environment's state directory. */
export function ownSwarmPinFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "own-swarm.json");
}

/**
 * Reads `.opscrew/own-swarm.json`, or returns `undefined` before the first deploy (ENOENT).
 * A damaged or unreadable file stops immediately so OpsCrew never treats unknown data placement
 * as "not deployed yet".
 */
export async function readOwnSwarmPin(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
): Promise<OwnSwarmPin | undefined> {
  const file = ownSwarmPinFile(paths);
  const damaged = () =>
    new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew's record of the Swarm cluster and node that keep your app's data (${toPosixRelative(paths.root, file)}) is damaged, so it cannot verify where the data lives. Nothing was changed.`,
      {
        hint: `Write {"clusterId": "<cluster-id>", "dataNodeId": "<node-id>"} back into ${toPosixRelative(paths.root, file)} (from \`docker info\` on the manager that runs your app's database), then run the command again.`,
      },
    );
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw damaged();
  }
  try {
    return OwnSwarmPinSchema.parse(JSON.parse(text));
  } catch {
    throw damaged();
  }
}

/** Records the Swarm cluster and data node atomically in `.opscrew/own-swarm.json`. */
export async function recordOwnSwarmPin(
  paths: Pick<ProjectPaths, "stateDir">,
  pin: OwnSwarmPin,
): Promise<void> {
  const valid = OwnSwarmPinSchema.parse(pin);
  await writeFileAtomic(ownSwarmPinFile(paths), `${JSON.stringify(valid, null, 2)}\n`);
}

/** Removes `.opscrew/own-swarm.json` after the Swarm stack has been removed by `destroy`. */
export async function removeOwnSwarmPin(paths: Pick<ProjectPaths, "stateDir">): Promise<void> {
  await rm(ownSwarmPinFile(paths), { force: true });
}

/**
 * Refuses provisioning an own server with standalone Compose while `.opscrew/own-swarm.json`
 * still records a Swarm stack for this app (for every app, #623).
 */
export async function requireNoOwnSwarmPin(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
  plan: Pick<DeployPlan, "app">,
  flags = "",
): Promise<void> {
  const pin = await readOwnSwarmPin(paths);
  if (pin === undefined) return;
  const stackName = swarmStackName(plan.app.name);
  const pinRel = toPosixRelative(paths.root, ownSwarmPinFile(paths));
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This app is still recorded as a Docker Swarm stack ("${stackName}") in ${pinRel}, so deploying it with standalone Docker Compose would run it beside that stack. Nothing was changed.`,
    {
      hint: `Remove the Swarm stack first: either run \`docker stack rm ${stackName}\` on the Swarm manager, wait until \`docker ps\` no longer shows its containers, and delete ${pinRel}; or set \`server.swarm\` back to \`yes\` in \`opscrew interview${flags}\`, run \`opscrew design${flags}\` and \`opscrew destroy${flags}\`, then set \`server.swarm\` back to \`no\` in \`opscrew interview${flags}\` and run \`opscrew design${flags}\`. Then run \`opscrew provision${flags}\` again. Compose uses different volume names (\`${plan.app.name}_…\`) than Swarm (\`${stackName}_…\`), so Compose starts empty; copy the data from the Swarm volumes first if you want to keep it.`,
    },
  );
}

/**
 * Refuses provisioning an own server with standalone Compose while the server still has the app's
 * Docker Swarm stack (`opscrew-<app>`) or while `docker stack ls` failed on an active Swarm
 * manager (for every app, #623).
 */
export function requireNoOwnSwarmStackOnHost(
  plan: Pick<DeployPlan, "app">,
  facts: Pick<HostFacts, "docker">,
  flags = "",
): void {
  const stackName = swarmStackName(plan.app.name);
  const volumeNote = `Compose uses different volume names (\`${plan.app.name}_…\`) than Swarm (\`${stackName}_…\`), so Compose starts empty; copy the data from the Swarm volumes first if you want to keep it.`;
  if (facts.docker.swarmStacksCheckFailed === true) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Your server is an active Docker Swarm manager, and OpsCrew could not run \`docker stack ls\` to check whether the Swarm stack "${stackName}" is still running there. Nothing was changed.`,
      {
        hint: `Check \`docker stack ls\` on the Swarm manager. If "${stackName}" is still there, remove it with \`docker stack rm ${stackName}\` and wait until \`docker ps\` no longer shows its containers, then run \`opscrew provision${flags}\` again. ${volumeNote}`,
      },
    );
  }
  if (!facts.docker.swarmStacks?.includes(stackName)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Your server still has the Docker Swarm stack "${stackName}", so deploying "${plan.app.name}" with standalone Docker Compose would run two copies on the same server. Nothing was changed.`,
    {
      hint: `Run \`docker stack rm ${stackName}\` on the Swarm manager, wait until \`docker ps\` no longer shows its containers, then run \`opscrew provision${flags}\` again. ${volumeNote}`,
    },
  );
}

/** Resolved own-Swarm cluster/node identity, plus any multi-manager advisory (ADR 0045). */
export interface ResolvedOwnSwarm {
  clusterId: string;
  dataNodeId: string;
  managers: number;
  /** True when `.opscrew/own-swarm.json` already existed (repeat deploy / owned stack). */
  pinned: boolean;
  /** Plain-English note when the cluster has more than one manager (ADR 0045). */
  multiManagerNote?: string;
}

/**
 * Validates read-only {@link SwarmHostFacts} against the plan and `.opscrew/own-swarm.json`:
 * - Refuses inactive Swarm, worker nodes, or missing cluster/node IDs.
 * - Refuses any cluster ID or node ID mismatch against the recorded pin (L1: data never moves
 *   silently to another node's empty volume).
 * - Allows multi-manager Swarms (`managers > 1`, ADR 0045) and returns an advisory explaining that
 *   stateful services stay pinned to `dataNodeId` while stateless services schedule across the
 *   cluster.
 */
export async function resolveOwnSwarmNode(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
  plan: DeployPlan,
  facts: SwarmHostFacts,
  command: string,
): Promise<ResolvedOwnSwarm> {
  if (!facts.active) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${planFile(plan)} deploys the app to your own Docker Swarm, but Docker Swarm is not active on this server. Nothing was changed.`,
      {
        hint: "Initialize or join your Docker Swarm cluster yourself (`docker swarm init`), or switch back to standalone Compose with `opscrew interview` and `opscrew design`. OpsCrew never initializes Swarm clusters.",
      },
    );
  }
  if (!facts.controlAvailable) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "This server is a Docker Swarm worker node, which cannot deploy Swarm stacks. Nothing was changed.",
      {
        hint: "Connect OpsCrew to a Swarm manager node in `opscrew interview`, then run the command again.",
      },
    );
  }
  if (facts.clusterId === undefined || facts.nodeId === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Docker did not report this manager's Swarm cluster ID and node ID, so OpsCrew cannot safely pin the app's data. Nothing was changed.",
      { hint: "Check `docker info` on the Swarm manager and ensure the cluster is healthy." },
    );
  }

  const recorded = await readOwnSwarmPin(paths);
  const pinRel = toPosixRelative(paths.root, ownSwarmPinFile(paths));
  if (recorded !== undefined) {
    if (recorded.clusterId !== facts.clusterId) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `This app is pinned to Docker Swarm cluster ${recorded.clusterId}, but SSH now reaches cluster ${facts.clusterId}. OpsCrew never deploys to a different Swarm cluster automatically. Nothing was changed.`,
        {
          hint: `Connect OpsCrew back to a manager of cluster ${recorded.clusterId} and run \`${command}\` again. To move intentionally to cluster ${facts.clusterId}, copy your volumes (${swarmStackName(plan.app.name)}_…) there, delete ${pinRel}, and run \`${command}\`.`,
        },
      );
    }
    if (recorded.dataNodeId !== facts.nodeId) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Your app's data is pinned to Swarm node ${recorded.dataNodeId}, where OpsCrew first deployed it, but SSH now reaches node ${facts.nodeId}. OpsCrew never moves the app's data to another node: its databases would start there on empty volumes. Nothing was changed.`,
        {
          hint: `Connect OpsCrew back to manager node ${recorded.dataNodeId}, then run \`${command}\` again. To move the data on purpose: stop the app, copy its volumes (${swarmStackName(plan.app.name)}_…) to node ${facts.nodeId}, delete ${pinRel}, then run \`${command}\`: it pins the data to the new node.`,
        },
      );
    }
  }

  const managers = facts.managers ?? 1;
  const multiManagerNote =
    managers > 1
      ? `This Swarm has ${managers} managers. OpsCrew pins stateful services (databases and persistent volumes) to manager node ${facts.nodeId} (node.id == ${facts.nodeId}), while stateless services can schedule across the cluster.`
      : undefined;

  return {
    clusterId: facts.clusterId,
    dataNodeId: facts.nodeId,
    managers,
    pinned: recorded !== undefined,
    ...(multiManagerNote !== undefined ? { multiManagerNote } : {}),
  };
}

/**
 * Refuses any feature in `plan` that a Swarm stack does not support yet (FR-7509), delegating to
 * the shared {@link requireSwarmStack} check.
 */
export function requireOwnSwarmStack(plan: DeployPlan): void {
  if (!isOwnSwarmPlan(plan)) return;
  requireSwarmStack(plan);
}

/**
 * Stops when OpsCrew has no way to bring `plan`'s image to the user's own Swarm: the image comes from
 * GitHub Container Registry, built by the environment's own workflow on GitHub Actions
 * ({@link ownSwarmImageTag}). A plan that is promoted from another environment builds none.
 */
export function requireOwnSwarmDeploys(
  plan: Pick<DeployPlan, "target" | "cicd" | "environment" | "app">,
): void {
  if (!isOwnSwarmPlan(plan)) return;
  if (!onGitHub(plan.cicd)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew can deploy to your own Docker Swarm only from a repository on GitHub so far, and this plan is for ${gitPlatformByCicdProvider(plan.cicd.provider).displayName}. Nothing was changed.`,
      {
        hint: "Host the repository on GitHub, or set `server.swarm` to `no` in `opscrew interview` and run `opscrew design` again to run the app on that server with Docker Compose.",
      },
    );
  }
  const from = plan.environment?.deploySource;
  const name = plan.environment?.name ?? "prod";
  const key = plan.app.key === undefined ? "" : ` --app ${plan.app.key}`;
  if ((plan.environment?.runner ?? "github") !== "github" || plan.environment?.build === "runner") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${name}'s workflow would run on a runner of your own, which OpsCrew doesn't set up for an environment on your own Docker Swarm yet. Nothing was changed.`,
      {
        hint: `Have GitHub's machines build it: run \`opscrew env set ${name}${key} --runner github\`, then the command again.`,
      },
    );
  }
  if (from?.from === "promote") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${name} takes the versions ${from.source} ran (\`opscrew promote\`), which OpsCrew can't do yet for an environment on your own Docker Swarm. Nothing was changed.`,
      {
        hint: `Have ${name} built from its branch: run \`opscrew env set ${name}${key} --from main\`, then the command again. Each version still goes live only when you run \`opscrew provision\`.`,
      },
    );
  }
}

/** Where the user sees how an app on their own Docker Swarm runs. */
export const SWARM_SHOWS =
  "`opscrew status` and `opscrew verify` check the stack, `opscrew logs` shows its services' lines, and `docker stack ps` on the Swarm manager shows how they run.";

/**
 * Stops a command that works with the app's containers in Docker Compose, which an app on the user's
 * own Docker Swarm has none of: `what` it does, as the end of "OpsCrew can't …", and what to do
 * instead.
 */
export function refuseOnOwnSwarm(
  plan: Pick<DeployPlan, "target" | "app">,
  what: string,
  hint: string,
): void {
  if (!isOwnSwarmPlan(plan)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} runs on your own Docker Swarm, where OpsCrew can't ${what} yet. Nothing was changed.`,
    { hint },
  );
}

/**
 * What must be true of the Swarm's nodes for `target.overlayEncrypted`, said by design and before a
 * deploy; none without it.
 */
export function swarmEncryptionWarnings(plan: Pick<DeployPlan, "target">): string[] {
  if (!swarmOverlayEncrypted(plan)) return [];
  return [
    "target.overlayEncrypted encrypts the app's traffic between the Swarm's nodes (IPsec). The firewall of every node, and a cloud's own in front of it, must let IP protocol 50 (ESP) through between all of them, besides TCP 2377, TCP and UDP 7946 and UDP 4789; without it, services on different nodes can't reach each other. It works between Linux nodes only: on a Windows node, containers lose the network without an error. It costs CPU time and 26 more bytes of every packet. To turn it on or off for a stack that runs, its services and networks must be removed and made again: the app is down until the next deploy has finished.",
  ];
}

/**
 * What a Swarm can't see of a new copy of the app when there are several and it can't ask the image
 * for the health path (a minimal image without a shell or a program that fetches a page).
 */
export function swarmCopiesWarnings(plan: DeployPlan): string[] {
  const copies = plan.app.replicas ?? 1;
  if (copies === 1 || swarmChecksHealthPath(plan)) return [];
  return [
    `The app's image has nothing to check ${webProcessOf(plan)?.healthPath} with, so on the Swarm a new copy counts as good once its process has run for 30 seconds, whether or not it answers. An update that starts but can't serve visitors would replace all ${copies} copies. With your own Dockerfile and wget or curl in the image, the Swarm asks each copy first.`,
  ];
}

/**
 * Warns when any enabled companion mounts `tmpfs` folders on a Swarm: tmpfs data lives in memory
 * and counts against the companion's `memoryMb` (`deploy.resources.limits.memory`) cgroup limit.
 */
export function swarmCompanionTmpfsWarnings(plan: Pick<DeployPlan, "companions">): string[] {
  const withTmpfs = companionsOf(plan).filter((c) => (c.tmpfs ?? []).length > 0);
  if (withTmpfs.length === 0) return [];
  const names = listText(withTmpfs.map((c) => c.name));
  const one = withTmpfs.length === 1;
  return [
    `Companion ${names} ${one ? "mounts" : "mount"} in-memory tmpfs folders on the Swarm. Files written to tmpfs count against ${one ? "its" : "each companion's"} memory limit (memoryMb / deploy.resources.limits.memory), so size memoryMb to cover both process RAM and tmpfs usage.`,
  ];
}

/**
 * Warns when a public Swarm app enables `security.cloudflareAccess`: OpsCrew does not edit Swarm
 * node firewalls, so the user must restrict origin ports 80/443 to Cloudflare IPs (or use Tunnel
 * mode) to prevent direct origin bypass (FR-11313).
 */
export function swarmCloudflareAccessWarnings(
  plan: Pick<DeployPlan, "target" | "security">,
): string[] {
  if (plan.security.cloudflareAccess === undefined) return [];
  const publicOwnSwarm =
    plan.target.provider === "own" && plan.target.swarm === true && plan.target.access === "public";
  const publicPortainerSwarm =
    plan.target.provider === "portainer" &&
    plan.target.swarm === true &&
    plan.target.web.mode !== "tunnel";
  if (!publicOwnSwarm && !publicPortainerSwarm) return [];
  return [
    "security.cloudflareAccess is enabled on a public Docker Swarm, and OpsCrew does not modify your Swarm nodes' firewalls. Restrict inbound traffic on ports 80 and 443 on your Swarm nodes to Cloudflare IP ranges only (or switch to Cloudflare Tunnel mode), otherwise direct requests to your nodes' public IP can bypass Cloudflare Access.",
  ];
}

/**
 * The refusal when the stack's `networks`, as the Swarm has them now, are not as
 * `target.overlayEncrypted` asks: `docker stack deploy` leaves a network that exists as it is, and
 * says nothing. `steps`: how to have them made again on this target. `undefined` when they are.
 */
export function swarmEncryptionRefusal(
  plan: Pick<DeployPlan, "app" | "target" | "environment">,
  networks: readonly SwarmNetwork[],
  steps: string,
): OpsCrewError | undefined {
  const wanted = swarmOverlayEncrypted(plan);
  const other = networks.filter(({ encrypted }) => encrypted !== wanted).map(({ name }) => name);
  if (other.length === 0) return undefined;
  const file = planFile(plan);
  const [are, asks, back] = wanted
    ? ["not encrypted", "asks for encryption", `remove target.overlayEncrypted from ${file}`]
    : ["encrypted", "doesn't ask for it", `set target.overlayEncrypted to true in ${file}`];
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The app's networks on the Docker Swarm (${listText(other)}) are ${are}, and ${file} ${asks} (target.overlayEncrypted). Docker can't change a network that exists: a deploy would leave them as they are and not say so. Nothing on the Swarm was changed.`,
    { hint: `${steps} To leave them as they are, ${back}.` },
  );
}

/** Swarm's words for the state of a service's last update, where it says more than "done". */
export const SWARM_UPDATES: Readonly<Record<string, string>> = {
  updating: "an update is running",
  paused: "its last update failed and stopped half-way",
  rollback_started: "its last update failed, and Swarm is going back to the version before",
  rollback_paused: "its last update failed, and so did going back to the version before",
  rollback_completed: "its last update failed, so Swarm went back to the version before",
};

/**
 * What the services of the stack `stack` run otherwise than `approved`, the app's image in the last
 * approved deploy, one sentence for each: another version of the app, or an update that didn't end
 * well. `updating` names the services an update still runs for. The number of copies says none of it:
 * after Swarm went back, every copy of the old version runs.
 */
export function swarmVersionDifferences(
  stack: string,
  versions: readonly SwarmServiceVersion[],
  approved: string | undefined,
): { differences: string[]; updating: string[] } {
  const nameOf = (image: string) => image.replace(/@.*$/, "").replace(/:[^/:]*$/, "");
  const digestOf = (image: string) => /@(sha256:[0-9a-f]{12})/.exec(image)?.[1] ?? image;
  const differences: string[] = [];
  const updating: string[] = [];
  for (const { name, image, update } of versions) {
    const service = name.slice(stack.length + 1);
    if (update === "updating") updating.push(service);
    const said = update === undefined || update === "updating" ? undefined : SWARM_UPDATES[update];
    const other =
      approved !== undefined && nameOf(image) === nameOf(approved) && image !== approved
        ? `runs ${digestOf(image)}, not the approved ${digestOf(approved)}`
        : undefined;
    if (other === undefined && said === undefined) continue;
    differences.push(
      other === undefined
        ? `${service}: ${said}.`
        : `${service} ${other}${said === undefined ? "" : `: ${said}`}.`,
    );
  }
  return { differences, updating };
}

/** What a deploy that stopped before the app's new version left, and the command that goes on. */
export const SWARM_UNFINISHED =
  "The last deploy stopped before the app's new version: in the data services, their one-time setup or the release command. What ran before goes on. `opscrew provision` does the whole deploy again.";

/** The services among `all` that should run: all but those `plan`'s stack runs once. */
export function longRunning<T extends { name: string }>(plan: DeployPlan, all: readonly T[]): T[] {
  const once = new Set(
    swarmOneShots(plan).map((name) => `${swarmStackName(plan.app.name)}_${name}`),
  );
  return all.filter(({ name }) => !once.has(name));
}

/** Parses Docker Swarm replica counts (`"1/1"`, `"2/3"`) consistently across verify and drift. */
export function parseSwarmReplicas(
  replicas: string,
): { running: number; desired: number } | undefined {
  const match = replicas.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { running: Number.parseInt(match[1], 10), desired: Number.parseInt(match[2], 10) };
}

/** Host/ingress ports an own Swarm stack publishes (`[80, 443]` for public web, plus declared publicPorts). */
export function ownSwarmPublishedPorts(plan: DeployPlan): (number | SwarmPublishedPort)[] {
  const web: number[] =
    webProcessOf(plan) === undefined ||
    (plan.target.provider === "own" && plan.target.access === "tunnel")
      ? []
      : [80, 443];
  const extra: SwarmPublishedPort[] = allPublicPortsOf(plan).map(({ port, protocol }) => ({
    port,
    protocol,
  }));
  return [...web, ...extra];
}

/**
 * The image each of `plan`'s services runs in the stack `stack`, by the service's name in the plan;
 * `undefined` when `versions` leaves one out that the Swarm lists (`facts`).
 */
export function runningServiceImages(
  plan: DeployPlan,
  stack: string,
  versions: readonly SwarmServiceVersion[],
  facts: Pick<SwarmHostFacts, "services">,
): Record<string, string> | undefined {
  const images: Record<string, string> = {};
  for (const { name } of plan.services) {
    const image = versions.find((version) => version.name === `${stack}_${name}`)?.image;
    if (image !== undefined) images[name] = image;
    else if (facts.services.some((service) => service.name === `${stack}_${name}`))
      return undefined;
  }
  return images;
}

/**
 * {@link runningServiceImages}, read from the manager before a deploy of a stack that runs. It stops
 * when they can't be read: without them a deploy could take a database down to an older image. With
 * `every`, also the image of each other service there.
 */
export async function requireRunningImages(
  plan: DeployPlan,
  stack: string,
  remote: RemoteExec,
  facts: Pick<SwarmHostFacts, "services">,
  rerun: string,
  every = false,
): Promise<Record<string, string>> {
  const versions = await swarmServiceVersions(remote, stack).catch(() => undefined);
  const images = versions && runningServiceImages(plan, stack, versions, facts);
  if (images !== undefined && every) {
    for (const { name, image } of versions ?? []) images[name.slice(stack.length + 1)] = image;
  }
  if (images !== undefined) return images;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    "OpsCrew could not read which images the app's services run on your Docker Swarm, so it can't tell whether a database there is newer than the one it would deploy. Nothing was changed.",
    {
      hint: `On the manager, as the user OpsCrew connects with, check that \`docker service ls\` and \`docker service inspect\` work for the services of the stack ${stack}, then run \`${rerun}\` again.`,
    },
  );
}

/** {@link keptImageText} of a service of the stack `stack`: its image is changed on the manager. */
export function keptSwarmImageText(kept: KeptServiceImage, stack: string): string {
  return keptImageText(
    kept,
    "on your Docker Swarm",
    `run \`docker service update --image ${kept.ours} ${stack}_${kept.service}\` on the manager`,
  );
}

/** The image of each service in the stack `content` that the Swarm runs (`running`), jobs included. */
function runningStackImages(
  content: string,
  running: Readonly<Record<string, string>>,
): Record<string, string> {
  const { services } = parseYaml(content) as { services: Record<string, { image: string }> };
  return Object.fromEntries(
    Object.entries(services).flatMap(([name, { image }]) =>
      running[name] === undefined ? [] : [[name, image]],
    ),
  );
}

/**
 * The image each of `plan`'s services gets where OpsCrew renders `rendered` and the Swarm runs `running`:
 * the running one where it holds its place as a committed file's does ({@link keptServiceImage}). Only these
 * services are compared: a companion's image is the plan's, and a Swarm has no Dependabot for OpsCrew's
 * other images.
 */
function keptImages(
  plan: DeployPlan,
  rendered: Readonly<Record<string, string>>,
  running: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    plan.services.flatMap(({ name }) => {
      const [ours, image] = [rendered[name], running[name]];
      return ours === undefined || image === undefined
        ? []
        : [[name, keptServiceImage(image, ours)]];
    }),
  );
}

/**
 * Renders the Swarm stack for the user's own Swarm manager over SSH:
 * settings files use `configs: "file"` (`./configs/<key>`) written beside `/srv/apps/<app>/swarm-stack.yaml`,
 * and stateful services are pinned to `dataNodeId`. `run` tells this deploy's one-time setups and
 * release command from the last one's. With `running`, the images the plan's services run there now
 * ({@link runningServiceImages}), one of them that isn't older than OpsCrew's stays, in every stage;
 * with `unchanged`, each service the Swarm runs keeps its image, whatever it is.
 */
export function ownSwarmStack(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "acmeEmail" | "originTls">,
  dataNodeId: string,
  image?: string,
  run?: string,
  /** The companions a version uses there now ({@link usedCompanions}). */
  keptCompanions?: readonly string[],
  running: Readonly<Record<string, string>> = {},
  unchanged = false,
): {
  rendered: RenderedSwarmStack;
  configFiles: SwarmConfigFile[];
  ports: (number | SwarmPublishedPort)[];
  /** What the stack does to the images in `running`. */
  images: ServiceImageChanges;
  /** The image of each service in `running` in the stack, for what else starts it: the restore drill. */
  serviceImages: Readonly<Record<string, string>>;
} {
  const ours = renderSwarmStack(plan, ctx, {
    configs: "file",
    dataNodeId,
    ...(image !== undefined ? { image } : {}),
    ...(run !== undefined ? { run } : {}),
    ...(keptCompanions !== undefined ? { keptCompanions } : {}),
  });
  const pinned = {
    ...serviceImagesOf(ours.stack.content),
    // Also the web server and the jobs, which that leaves out.
    ...(unchanged ? runningStackImages(ours.stack.content, running) : {}),
  };
  const serviceImages = unchanged
    ? Object.fromEntries(
        // The app's image is the version this run sends.
        Object.entries(running).filter(([name]) => image === undefined || pinned[name] !== image),
      )
    : keptImages(plan, pinned, running);
  const withImages = (text: string) => withServiceImages(text, pinned, serviceImages);
  const rendered: RenderedSwarmStack = {
    ...ours,
    stack: { ...ours.stack, content: withImages(ours.stack.content) },
    ...(ours.stages === undefined
      ? {}
      : {
          stages: {
            ...ours.stages,
            before: withImages(ours.stages.before),
            ...(ours.stages.release === undefined
              ? {}
              : { release: withImages(ours.stages.release) }),
          },
        }),
  };
  const configFiles: SwarmConfigFile[] = rendered.configs.map(({ path, content }) => ({
    path,
    content,
  }));
  return {
    rendered,
    configFiles,
    ports: ownSwarmPublishedPorts(plan),
    images: serviceImageChanges(running, serviceImagesOf(rendered.stack.content)),
    serviceImages,
  };
}

/** The companions among `uses` that run and that a finished deploy started, by their plan's names. */
export function usedCompanions(
  plan: DeployPlan,
  stackName: string,
  uses: readonly SwarmServiceUse[],
): string[] {
  return companionsOf(plan)
    .map(({ name }) => name)
    .filter((name) =>
      uses.some(
        (use) =>
          use.name === `${stackName}_${name}` &&
          use.runs &&
          !use.labels.includes(SWARM_NEW_COMPANION),
      ),
    );
}

/**
 * Stops when a companion of `plan` writes to a folder that another one still writes to on the Swarm
 * (#621), as after a change of its name. Swarm starts the new one while the old one still stops, and
 * two database servers on one folder damage its data. Nothing was changed yet.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming both, and how to stop the old one first.
 */
export function requireNoOldSwarmCompanion(
  plan: DeployPlan,
  stackName: string,
  uses: readonly SwarmServiceUse[],
  rerun: string,
): void {
  const containers = uses.map(({ name, image, runs, writes }) => ({
    container: name,
    service: name.slice(stackName.length + 1),
    image,
    running: runs,
    writes,
  }));
  const olds = oldCompanions(plan, stackName, containers).filter(
    // One only gives new folders their owner. The other has the app's folders while its command runs,
    // also when a first deploy was cut there and no `app` tells whose image it runs.
    ({ service }) => service !== COMPANION_FOLDERS_SERVICE && service !== SWARM_RELEASE_SERVICE,
  );
  const [old] = olds;
  if (old === undefined) return;
  const { service, companion, folder } = old;
  const names = [...new Set(olds.map(({ container }) => `${container}=0`))].join(" ");
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The companion ${companion} writes to the folder ${folder}, where ${service} of the version before still runs. Docker Swarm would start ${companion} while ${service} still stops, and two at once can damage the data. Nothing was changed.`,
    {
      hint: `Keep the old companion's name and folder in ${planFile(plan)}. Or stop it first on the Swarm manager, which takes it from the app until the deploy is done: \`docker service scale ${names}\`. Then run \`${rerun}\` again.`,
    },
  );
}

/**
 * What the running services `services` ({@link swarmServiceEnv}) have for each variable the
 * rendered stack passes to them, alone (`POSTGRES_PASSWORD: ${OPSCREW_DB_PASSWORD}`) or within
 * other text (`NEO4J_AUTH: neo4j/${OPSCREW_SVC_GRAPH_PASSWORD}`); one passed alone goes first.
 */
export function runningStackValues(
  swarm: RenderedSwarmStack,
  stackName: string,
  services: ReadonlyMap<string, ReadonlyMap<string, string>>,
): Map<string, string> {
  const stack = StackEnvironmentSchema.parse(parseYaml(swarm.stack.content));
  const values = new Map<string, string>();
  for (const [service, { environment }] of Object.entries(stack.services)) {
    const env = services.get(`${stackName}_${service}`);
    for (const [name, text] of Object.entries(environment ?? {})) {
      const [, before = "", variable, after = ""] =
        (typeof text === "string" ? /^([^$]*)\$\{(\w+)\}([^$]*)$/.exec(text) : null) ?? [];
      const value = env?.get(name);
      if (variable === undefined || value === undefined) continue;
      const alone = before === "" && after === "";
      if (
        (alone || !values.has(variable)) &&
        value.length > before.length + after.length &&
        value.startsWith(before) &&
        value.endsWith(after)
      ) {
        values.set(variable, value.slice(before.length, value.length - after.length));
      }
    }
  }
  return values;
}

const StackEnvironmentSchema = z.object({
  services: z.record(
    z.string(),
    z.object({ environment: z.record(z.string(), z.unknown()).optional() }),
  ),
});

/**
 * Assembles the exact environment map required by `applySwarmPlan` (streamed over stdin only,
 * never written to disk or argv). Missing OpsCrew-managed variables stop plainly rather than
 * passing empty passwords.
 */
export function ownSwarmStackEnv(
  swarm: RenderedSwarmStack,
  values: {
    app: Readonly<Record<string, string>>;
    appNames: readonly string[];
    opscrew: Readonly<Record<string, string | undefined>>;
  },
  held: readonly string[] = [],
): Record<string, string> {
  const env: Record<string, string> = {};
  const missing: string[] = [];
  const files = [swarm.stages?.before, swarm.stages?.release, swarm.stack.content];
  const named = files.flatMap((content) =>
    content === undefined ? [] : swarmStackEnvKeys(content),
  );
  const keys = [...new Set([...named, ...held])].sort();
  // By their names in the stack's environment.
  const appNames = new Map(
    [...values.appNames, ...Object.keys(values.app)].map((name) => [swarmAppVariable(name), name]),
  );
  for (const key of keys) {
    if (Object.hasOwn(values.opscrew, key)) {
      const value = values.opscrew[key];
      if (value === undefined) missing.push(key);
      else env[key] = value;
      continue;
    }
    const name = appNames.get(key);
    if (name === undefined) missing.push(key);
    else env[key] = values.app[name] ?? "";
  }
  if (missing.length > 0) {
    throw new OpsCrewError(
      "INTERNAL",
      `OpsCrew has no value for ${listText(missing)}, which the app's Swarm stack names, so it sends none rather than an empty one. Nothing on the Swarm was changed.`,
    );
  }
  return env;
}

/**
 * Formats an Own Swarm deploy tag name matching the GitHub Actions deploy-tag convention
 * (`deploy-<UTC yyyymmdd-hhmmss>`, or `deploy-<app.key>-<UTC yyyymmdd-hhmmss>`, FR-11317).
 */
export function formatOwnSwarmDeployTag(plan: Pick<DeployPlan, "app">, now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    "-",
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join("");
  const key = plan.app.key;
  return `deploy-${key === undefined ? "" : `${key}-`}${stamp}`;
}
