/**
 * Pure planning: from inspected facts to a host plan of fixed steps, each in place, to change or
 * blocked, plus blocking findings. No I/O; the plan holds no secrets.
 */
import { DOCKER_IPV6_TEXT, IPV6_APPROVED_FILE, IPV6_FORWARDING_TEXT } from "@opscrew/contracts";
import {
  canonicalJson,
  listText,
  OpsCrewError,
  plural,
  sha256Hex,
  upperFirst,
} from "@opscrew/core";
import { z } from "zod";
import { addonTaken, alloyLegacyBlocked, keyFingerprint, ownerGone } from "./addons";
import {
  type AdminPortsParams,
  adminPortRules,
  adminPortRulesOn,
  adminPortsBlocker,
  pagesOpened,
} from "./admin-ports";
import { needsEnvOf, type SharedAlloyMeta, SharedAlloyMetaSchema } from "./alloy-shared";
import { autoscaleStep, autoscaleTeardownStep, autoscaleUndoStep, poolStepOf } from "./autoscale";
import {
  ADDON_KINDS,
  ADDON_NAMES,
  ADDON_PROJECTS,
  type AddonKind,
  ALLOY_COMPOSE_TEMPLATE_FILE,
  ALLOY_DESTINATIONS,
  ALLOY_HTTP_PORT,
  ALLOY_NEEDS_FILE,
  ALLOY_SERVER_CONFIG,
  type AlloyDestination,
  APPS_DIR,
  addonDir,
  appDirs,
  BESZEL_AGENT_PORT,
  checkKeyComment,
  DATA_DIR,
  DOCKER_32BIT_FIXED,
  DRILL_DIR,
  DRILL_LIMIT_SECONDS,
  DRILL_MINUTE,
  DRILL_RECIPE,
  DRILL_SLOT_AFTER_HOURS,
  DRILL_VALUES,
  DRILLS_LOG,
  drillCronLine,
  drillProject,
  type EcdsaHostKeyType,
  EDGE_DIR,
  EDGE_PROJECT,
  FAIL2BAN_JAIL_PATH,
  fail2banJail,
  MIN_DOCKER_MAJOR,
  nextTunnelDir,
  PORTAINER_DIR,
  PORTAINER_PORT,
  PORTAINER_PROJECT,
  PORTAINER_REPOSITORY,
  previewCommand,
  previewCronLine,
  previewKeyComment,
  previewKeyLine,
  RUNNERS_DIR,
  runnerDir,
  runnerUnit,
  SHARED_DIRS,
  SSHD_HEADER,
  SSHD_MODULI_FILE,
  SUPPORTED_ARCH,
  SUPPORTED_OS,
  SYSCTL_FILE,
  snapshotsDir,
  sshdDropIn,
  TUNNEL_APP_PORT,
  tunnelDir,
  tunnelProject,
  UFW_ADMIN_PAGE_COMMENT,
  UFW_NETWORK_COMMENT,
  UFW_NETWORK_LOCAL_COMMENT,
  UFW_NETWORK_SSH_COMMENT,
  UFW_PUBLIC_PORT_COMMENT,
  UFW_SSH_COMMENT,
  UFW_WEB_COMMENT,
  unlockKeyCommand,
  unlockKeyComment,
  WEB_RULES,
} from "./constants";
import { buildCopyControlStep, copyControlInstalledFor } from "./copy-control";
import { crashLoopStep, crashLoopTeardownStep, crashLoopUndoStep } from "./crash-loop";
import { unlockScriptSha256 } from "./crypt-files";
import {
  DATA_VOLUME_GROW_SLACK,
  DATA_VOLUME_LABEL,
  DATA_VOLUME_MARKER_FILE,
  type DataVolumeFacts,
  DataVolumeFactsSchema,
  type DataVolumeInput,
  DataVolumeInputSchema,
  dataVolumeParams,
  GIB,
} from "./data-volume";
import { dnsUpdaterStep, dnsUpdaterTeardownStep, dnsUpdaterUndoStep } from "./dns-updater";
import {
  type AppRecord,
  alloyOwners,
  assumedApps,
  gameDataOf,
  type HostFacts,
  HostFactsSchema,
  type HostRecordEntry,
  otherActiveApps,
  type RunnerFact,
  type RunnerFacts,
  RunnerFactsSchema,
  readableRecords,
  runnerOf,
  tunnelOf,
  type UptimeReportFacts,
  UptimeReportFactsSchema,
  usesWebPorts,
  type WebFilterRules,
} from "./facts";
import {
  claimFindings,
  damagedRecords,
  type HostFindings,
  hostFindings,
  privilegeFindings,
} from "./findings";
import { buildGameAgentStep } from "./game-agent";
import { type GrantParams, GrantParamsSchema, grantEngine } from "./grant";
import { linuxGsmTeardownStep, linuxGsmUndoSteps } from "./linuxgsm";
import { mailcowRemovalStep } from "./mailcow";
import { nativeAgentRemovalStep } from "./native-game-agent";
import {
  clashingRoutes,
  DOCKER_POOLS,
  hostAddress,
  NetworkInterfaceSchema,
  type NetworkStepParams,
  NetworkStepParamsSchema,
  networkConfigPath,
  networkKeyPath,
  networkRange,
  networkStepFields,
  networkUnit,
} from "./network";
import { networkFileHashes, networkFilterFileHashes, networkUfwRules } from "./network-files";
import {
  LB_PRIVATE_INTERFACE,
  type NetworkFilterParams,
  NetworkFilterParamsSchema,
  type NetworkFilterRule,
  networkFilterChain,
  networkFilterFields,
  networkFilterScriptPath,
  networkFilterService,
  sortedRules,
} from "./network-filter";
import {
  canonicalSshSource,
  dockerStops32Bit,
  isLoopback,
  majorOf,
  networkHolds,
  publishesHostPort,
  publishesPort,
  ufwRuleCovers,
  ufwRuleExposes,
  WEB_FILTER_PORTS,
} from "./parse";
import { PLATFORM_RUNNER_KINDS } from "./platform-runner";
import { poolRehearsalStep } from "./pool-rehearsal";
import { poolUndoStep } from "./pool-removal";
import { PRIVATE_INTERFACE_FILE, PrivateInterfaceParamsSchema } from "./private-interface";
import { PINNED_IMAGE_RE } from "./privilege";
import {
  networkSshRule,
  type PublicSshParams,
  PublicSshParamsSchema,
  publicSshFields,
  publicSshRules,
} from "./public-ssh";
import {
  blockedRunnerSopsStep,
  hasRunnerSops,
  runnerSopsRemovalStep,
  runnerSopsStep,
} from "./runner-sops";
import {
  SERVER_FIREWALL_NETWORKS_FILE,
  SERVER_FIREWALL_RULES,
  SERVER_FIREWALL_SERVICE,
  SERVER_FIREWALL_TABLE,
  type ServerFirewallNetworksRecord,
  type ServerFirewallParams,
  ServerFirewallParamsSchema,
  sameServerFirewallNetworks,
  serverFirewallFields,
} from "./server-firewall";
import {
  SSH_FIREWALL_RULES,
  SSH_FIREWALL_SERVICE,
  SSH_FIREWALL_TABLE,
  sshFirewallFileHashes,
  sshFirewallListing,
  sshPortsText,
  sshSources,
} from "./ssh-firewall";
import {
  ADDON_FILE_PARAM,
  appRecord,
  dataKeptRecord,
  HubPublicKeySchema,
  type RunAs,
  type SecondAppRecord,
  stepScripts,
} from "./steps";
import {
  STORAGE_DROP_IN,
  STORAGE_EDGE_DIR,
  STORAGE_EDGE_NETWORK,
  STORAGE_GROUP,
  STORAGE_KEYS_FILE,
  STORAGE_KEYS_FOLDER,
  STORAGE_OWNER_FILE,
  STORAGE_SFTP_USER,
  type StorageFacts,
  StorageFactsSchema,
  type StorageInput,
  StorageInputSchema,
  StorageRootSchema,
  storageKeyLine,
  storageSftpDropIn,
} from "./storage";
import {
  normalizeControlUrl,
  TAILSCALE_DEFAULT_CONTROL_URL,
  TAILSCALE_DOCKER_DROP_IN,
  TAILSCALE_INTERFACE,
  type TailscaleMeshParams,
  TailscaleMeshParamsSchema,
  tailscaleMeshFields,
} from "./tailscale";
import { tuningStep, tuningTeardownStep, tuningUndoStep } from "./tuning";
import {
  type AccessMode,
  type AnyRunner,
  AnyRunnerSchema,
  AppNameSchema,
  type DesiredDrills,
  DesiredDrillsSchema,
  type DesiredHost,
  DesiredHostSchema,
  type DesiredPlatformRunner,
  type DesiredRunner,
  type DesiredRunnerHost,
  DesiredRunnerHostSchema,
  type DesiredRunnerKey,
  DesiredRunnerKeySchema,
  DesiredUptimeReportSchema,
  EnvNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostFinding,
  type HostPlan,
  type HostStep,
  type HostStepId,
  ProjectIdSchema,
  PublicKeyLineSchema,
  RepositoryNameSchema,
  RepositoryUrlSchema,
  ServerNameSchema,
  ServiceNameSchema,
  sameRepository,
} from "./types";
import {
  uptimeReportInstance,
  uptimeReportRemoval,
  uptimeReportStep,
  uptimeReportTeardownStep,
  uptimeReportUndoStep,
} from "./uptime-report";
import {
  sortedIpv6Networks,
  sortedNetworks,
  WEB_FILTER_SERVICE,
  WEB_FILTER_TABLE,
  webFilterFileHashes,
  webFilterTable6Hash,
} from "./web-filter";

export function parseFacts(facts: HostFacts): HostFacts {
  const parsed = HostFactsSchema.safeParse(facts);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", "The server facts are not valid.", {
      hint: "Inspect the server again with OpsCrew before planning.",
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/**
 * `input` as `schema` reads it, or an INVALID_INPUT error: `what` ("The settings for this server
 * are not valid") with the first problem, and `hint`.
 */
export function parseInput<T extends z.ZodType>(
  schema: T,
  input: unknown,
  what: string,
  hint: string,
): z.infer<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${what} (${issue?.path.join(".") || "input"}: ${issue?.message ?? "invalid"}).`,
      { hint, cause: parsed.error },
    );
  }
  return parsed.data;
}

const RepositoryInputSchema = z.object({ repositoryUrl: RepositoryUrlSchema.optional() });

/**
 * The project's repository a teardown or an undo is for (`input.repositoryUrl`); undefined when
 * it is unknown (the project has no usable remote named origin).
 */
function projectRepository(input: { repositoryUrl?: string }): string | undefined {
  return parseInput(
    RepositoryInputSchema,
    input,
    "The project's repository is not valid",
    "Point the project's remote named origin at its repository's own address, then try again. After the host, the address may hold only names of letters, digits, spaces, dots, dashes and underscores.",
  ).repositoryUrl;
}

function setupEntry(facts: HostFacts, step: HostStepId): HostRecordEntry | undefined {
  return facts.record?.changes.find((entry) => entry.step === step && entry.purpose === "setup");
}

/** Steps that are the plan's app's own; every other step is shared by the apps on the server. */
const APP_STEPS: ReadonlySet<HostStepId> = new Set([
  "deploy-key",
  "app-dirs",
  "app-record",
  "dns-updater",
  "crash-loop",
  "pool",
  "pool-rehearsal",
  "autoscale",
  "drills",
  "data-volume",
  "storage",
  "github-runner",
  "platform-runner",
  "tunnel-connector",
  "network",
  "network-filter",
  "admin-ports",
  "grant",
]);

function step(
  id: HostStepId,
  title: string,
  state: HostStep["state"],
  params: HostStep["params"],
  reason?: string,
  scope: HostStep["scope"] = APP_STEPS.has(id) ? "app" : "shared",
): HostStep {
  return reason === undefined
    ? { id, title, state, scope, params }
    : { id, title, state, scope, reason, params };
}

/**
 * Compose projects OpsCrew runs: every recorded app's and its tunnel connector's, the edge's, and
 * Portainer's.
 */
function opscrewProjects(facts: HostFacts): Set<string> {
  const apps = [
    ...readableRecords(facts.apps).map((record) => record.app),
    ...facts.tunnels.map((tunnel) => tunnel.app),
  ];
  return new Set([
    ...readableRecords(facts.apps).map((record) => record.composeProject),
    ...apps.map(tunnelProject),
    EDGE_PROJECT,
    PORTAINER_PROJECT,
  ]);
}

const quoted = (apps: readonly AppRecord[]) => listText(apps.map((record) => `"${record.app}"`));

/** Plain findings that make the rest of the facts unreliable; every step is blocked. */
function fatalFindings(facts: HostFacts, findings: HostFindings): HostFinding[] {
  const found = privilegeFindings(facts, findings);
  return found.length > 0 ? found : platformFindings(facts, findings);
}

/** An operating system, architecture or init OpsCrew does not support, or a damaged host record. */
function platformFindings(facts: HostFacts, findings: HostFindings): HostFinding[] {
  const found: HostFinding[] = [];
  const versions = SUPPORTED_OS[facts.os.id];
  if (!versions?.includes(facts.os.versionId)) {
    found.push(
      findings.unsupportedOs(facts.os.prettyName || `${facts.os.id} ${facts.os.versionId}`),
    );
  }
  if (!(SUPPORTED_ARCH as readonly string[]).includes(facts.arch)) {
    found.push(findings.unsupportedArch(facts.arch || facts.machine));
  }
  if (!facts.systemd) found.push(findings.noSystemd());
  if (facts.recordDamaged) found.push(findings.recordDamaged());
  return found;
}

function isWebPort(proto: string, port: number): boolean {
  return (proto === "tcp" && (port === 80 || port === 443)) || (proto === "udp" && port === 443);
}

/** What listens on 80/443 that is not OpsCrew's (the apps' Compose projects and the edge). */
function webPortUsers(facts: HostFacts, projects: ReadonlySet<string>): string[] {
  const ours = (project: string) => projects.has(project);
  const users = new Set<string>();
  for (const listener of facts.listeners) {
    if (!isWebPort(listener.proto, listener.port) || isLoopback(listener.address)) continue;
    if (listener.process === "docker-proxy") {
      const owner = facts.containers.find((container) =>
        publishesPort(container.ports, listener.port),
      );
      if (!owner) users.add(`a Docker container on port ${listener.port}`);
      continue;
    }
    users.add(`${listener.process || "a program"} on port ${listener.port}/${listener.proto}`);
  }
  for (const container of facts.containers) {
    if (ours(container.project)) continue;
    for (const port of [80, 443]) {
      if (publishesPort(container.ports, port)) {
        users.add(`the container ${container.name} on port ${port}`);
      }
    }
  }
  return [...users];
}

/**
 * What holds a local-only port OpsCrew needs (18080 for the app in tunnel mode, 9443 for
 * Portainer), on any address, other than the Compose projects `own`.
 */
function localPortUsers(facts: HostFacts, port: number, own: ReadonlySet<string>): string[] {
  const users = new Set<string>();
  const anyContainer = facts.containers.some((container) =>
    publishesPort(container.ports, port, true),
  );
  for (const listener of facts.listeners) {
    if (listener.proto !== "tcp" || listener.port !== port) continue;
    if (listener.process === "docker-proxy") {
      if (!anyContainer) users.add("a Docker container");
      continue;
    }
    users.add(listener.process || "another program");
  }
  for (const container of facts.containers) {
    if (own.has(container.project)) continue;
    if (publishesPort(container.ports, port, true)) users.add(`the container ${container.name}`);
  }
  return [...users];
}

/** UDP client sockets that a firewall with stateful rules does not break. */
const HARMLESS_UDP = new Set([68, 123, 323, 546, 5353]);

/**
 * Services reachable from other machines today that ufw's default deny would cut off. A service
 * an existing ufw rule lets in from every address (`open`) stays reachable.
 */
function wouldBlock(
  facts: HostFacts,
  sshPorts: readonly number[],
  web: boolean,
  open: (port: number, proto: "tcp" | "udp") => boolean,
): string[] {
  const found = new Set<string>();
  for (const listener of facts.listeners) {
    if (isLoopback(listener.address) || listener.process === "docker-proxy") continue;
    if (listener.proto === "tcp" && sshPorts.includes(listener.port)) continue;
    if (web && isWebPort(listener.proto, listener.port)) continue;
    if (listener.proto === "udp" && HARMLESS_UDP.has(listener.port)) continue;
    if (open(listener.port, listener.proto)) continue;
    found.add(`${listener.port}/${listener.proto} (${listener.process || "unknown program"})`);
  }
  return [...found];
}

function globMatch(name: string, pattern: string): boolean {
  const source = pattern
    .split("")
    .map((char) =>
      char === "*" ? ".*" : char === "?" ? "." : char.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${source}$`).test(name);
}

/** sshd user patterns may be `user@host`; only the user part matters for the deploy user. */
function userPart(pattern: string): string {
  const at = pattern.indexOf("@");
  return at >= 0 ? pattern.slice(0, at) : pattern;
}

function allowedBy(names: readonly string[], patterns: readonly string[], users: boolean): boolean {
  const clean = (p: string) => (users ? userPart(p) : p);
  const negated = patterns.filter((p) => p.startsWith("!")).map((p) => clean(p.slice(1)));
  const positive = patterns.filter((p) => !p.startsWith("!")).map(clean);
  return names.some(
    (name) => positive.some((p) => globMatch(name, p)) && !negated.some((p) => globMatch(name, p)),
  );
}

/** The sshd setting that would keep the deploy user out, or null. */
function deployBlockedBy(sshd: NonNullable<HostFacts["sshd"]>): string | null {
  const user = ["deploy"];
  const groups = ["deploy", "docker"];
  if (sshd.denyUsers.some((p) => globMatch("deploy", userPart(p.replace(/^!/, ""))))) {
    return `DenyUsers ${sshd.denyUsers.join(" ")}`;
  }
  if (sshd.denyGroups.some((p) => groups.some((g) => globMatch(g, p.replace(/^!/, ""))))) {
    return `DenyGroups ${sshd.denyGroups.join(" ")}`;
  }
  if (sshd.allowUsers.length > 0 && !allowedBy(user, sshd.allowUsers, true)) {
    return `AllowUsers ${sshd.allowUsers.join(" ")}`;
  }
  if (sshd.allowGroups.length > 0 && !allowedBy(groups, sshd.allowGroups, false)) {
    return `AllowGroups ${sshd.allowGroups.join(" ")}`;
  }
  return null;
}

/** First two fields of a public key line (type and key), without the comment. */
function keyId(line: string): string {
  return line.trim().split(/\s+/).slice(0, 2).join(" ");
}

const TITLES = {
  docker: `Docker Engine ${MIN_DOCKER_MAJOR} or newer and the Compose plugin from Docker's repository`,
  deployUser: "Deploy user with Docker access",
  sshd: "SSH hardening",
  ufw: "Firewall (ufw)",
  upgrades: "Turn on automatic security updates",
  runtime: `Create ${listText([...SHARED_DIRS])}, shared by the apps, owned by deploy`,
  tunnel: "Run the Cloudflare Tunnel connector",
  portainer: "Run Portainer CE",
  removeWebFilter: "Remove OpsCrew's web filter for Cloudflare's addresses",
  removeSshFirewall: `Remove OpsCrew's SSH firewall (its nftables table ${SSH_FIREWALL_TABLE})`,
  removeTunnel: "Remove the Cloudflare Tunnel connector",
  removePortainer: "Remove Portainer (its data volume stays)",
  removePortainerData: "Remove Portainer and its data",
  removeRunner: (app: string) => `Remove the GitHub Actions runner of "${app}"`,
};

/** "GitHub Actions" or "GitLab": whose runner it is, in titles and reasons. */
function runnerKind(runner: { platform?: DesiredPlatformRunner["platform"] | undefined }): string {
  return runner.platform === undefined
    ? "GitHub Actions"
    : PLATFORM_RUNNER_KINDS[runner.platform].name;
}

/** What a runner's removal does, in a plan's details. */
function runnerRemoval(app: string): string {
  return `As deploy, stops and disables its service ${runnerUnit(app)}, unregisters it from GitHub with a remove token fetched while this plan is applied (never part of this plan), and deletes ${runnerDir(app)}.`;
}

/** What installing the runner does, in a plan's details (`runAs`: how its step runs). */
function runnerInstall(app: string, runner: DesiredRunner, runAs: RunAs): string {
  const archive = `actions-runner-${runner.asset}-${runner.version}.tar.gz`;
  const first =
    runAs === "root"
      ? "As root, installs the runner's system libraries (those GitHub's installdependencies.sh picks for this release), lets deploy's services run without a login (loginctl enable-linger deploy), and restarts deploy's systemd user manager, and with it deploy's services, if it started before deploy joined the docker group. Then, as deploy, it downloads"
      : "As deploy (the server's first boot installed the runner's system libraries and lets deploy's services run without a login), it downloads";
  return `${first} ${archive} from GitHub and checks it against the SHA-256 ${runner.sha256}, extracts it to ${runnerDir(app)}, registers it with ${runner.repositoryUrl} as ${runner.name} with a registration token fetched while this plan is applied (never part of this plan), and runs it as deploy's systemd user service ${runnerUnit(app)} in the docker group (sg docker). The deploy job then runs on this server, and GitHub never connects to it. The runner updates itself.`;
}

interface SetupContext {
  facts: HostFacts;
  desired: DesiredHost;
  found: HostFinding[];
  findings: HostFindings;
  /**
   * The other apps set up on the server. While there are any, a shared part that is there stays
   * as it is: it is planned only when missing, and never removed or rewritten for this app.
   */
  others: AppRecord[];
  /** This app's record, when it is this project's (set up, or removed with its data kept). */
  own: AppRecord | null;
  /** Compose projects that are OpsCrew's (see {@link opscrewProjects}), this app's when `own`. */
  projects: ReadonlySet<string>;
  /** Why this app cannot be recorded on the server (its name or a hostname is taken). */
  conflict: string | undefined;
}

/** What the steps a runner machine's plan shares with a server's read and add to. */
type MachineContext = Pick<SetupContext, "facts" | "found" | "findings">;

/** `game`: the app is a game in Docker, beside the other apps `game.others` on the server. */
function dockerStep(
  { facts, found, findings }: MachineContext,
  game?: { others: readonly string[] },
): HostStep {
  const docker = facts.docker;
  const base = { distro: facts.os.id };
  const blocked = (finding: HostFinding, reason: string) => {
    found.push(finding);
    return step("docker", TITLES.docker, "blocked", { ...base, action: "none" }, reason);
  };
  switch (docker.kind) {
    case "snap":
      return blocked(findings.dockerSnap(), "Docker comes from Snap.");
    case "podman":
      return blocked(findings.dockerPodman(), "The docker command is Podman.");
    case "distro":
      return blocked(
        findings.dockerDistro(docker.conflicting.length > 0 ? docker.conflicting : ["docker.io"]),
        "Docker comes from the distribution's packages.",
      );
    case "other":
      return blocked(findings.dockerOther(), "Docker was installed some other way.");
    case "absent":
      if (docker.conflicting.length > 0) {
        return blocked(
          findings.dockerConflicts(docker.conflicting),
          `Installing Docker would remove ${docker.conflicting.join(", ")}.`,
        );
      }
      return step(
        "docker",
        `Install Docker Engine (${MIN_DOCKER_MAJOR} or newer) and the Compose plugin from Docker's repository`,
        "change",
        { ...base, action: "install" },
        "Docker is not installed. OpsCrew adds Docker's apt repository and installs Docker Engine, containerd and the Compose and Buildx plugins (not the convenience script).",
      );
    case "docker-repo": {
      const version = docker.version ?? "an unknown version";
      if (majorOf(docker.version) < MIN_DOCKER_MAJOR) {
        return step(
          "docker",
          `Upgrade Docker Engine to ${MIN_DOCKER_MAJOR} or newer from Docker's repository`,
          "change",
          { ...base, action: "upgrade" },
          `Docker Engine ${version} is older than ${MIN_DOCKER_MAJOR}, the first version that keeps ports published on 127.0.0.1 unreachable from other machines on the network. The Docker daemon restarts during the upgrade, so running containers restart too (those with a restart policy come back on their own).`,
        );
      }
      if (game !== undefined && dockerStops32Bit(docker.version)) {
        const others =
          game.others.length === 0 ? "" : `, those of ${listText(game.others)} on this server too`;
        return step(
          "docker",
          `Upgrade Docker Engine to ${DOCKER_32BIT_FIXED} or newer from Docker's repository`,
          "change",
          { ...base, action: "upgrade", minVersion: DOCKER_32BIT_FIXED },
          `Docker Engine ${version} stops 32-bit programs in containers from using the network, and SteamCMD, which installs and updates many games, is one. ${DOCKER_32BIT_FIXED} fixes that. The Docker daemon restarts during the upgrade, so all running containers may restart too${others} (those with a restart policy come back on their own). If this game's container keeps running through the upgrade, run \`opscrew restart\` afterwards: it gets the fix when it starts again.`,
        );
      }
      if (!docker.composePlugin || !docker.buildxPlugin) {
        return step(
          "docker",
          "Install the Docker Compose and Buildx plugins from Docker's repository",
          "change",
          { ...base, action: "plugins" },
          `Docker Engine ${version} is installed, but the Compose or Buildx plugin is missing.`,
        );
      }
      if (!docker.running) {
        return step(
          "docker",
          "Start Docker and start it at boot",
          "change",
          { ...base, action: "start" },
          `Docker Engine ${version} is installed but not running.`,
        );
      }
      return step(
        "docker",
        TITLES.docker,
        "in-place",
        { ...base, action: "none" },
        `Docker Engine ${version} from Docker's repository is installed and running.`,
      );
    }
  }
}

/** An interrupted dpkg run (a dropped connection during apt) is finished first, as its own step. */
function packageRepairStep(facts: HostFacts): HostStep | undefined {
  if (!facts.dpkgInterrupted) return undefined;
  return step(
    "package-repair",
    "Finish the interrupted package installation (dpkg --configure -a)",
    "change",
    {},
    "A package installation on this server stopped part-way (for example because a connection dropped); apt refuses to install anything until it is finished.",
  );
}

/**
 * Containers (running or stopped) and volume-only Compose projects OpsCrew did not create: not
 * the Compose projects `ours` (the apps', the edge's and the add-ons'). Sorted, at most `max`.
 */
function usersContainers(facts: HostFacts, ours: ReadonlySet<string>, max = 5): string[] {
  const names = new Set<string>();
  for (const container of facts.containers) {
    if (!ours.has(container.project)) names.add(container.name);
  }
  for (const project of facts.volumeProjects) {
    if (!ours.has(project) && !facts.containers.some((c) => c.project === project)) {
      names.add(`the volumes of the Compose project ${project}`);
    }
  }
  const sorted = [...names].sort();
  return sorted.length > max ? [...sorted.slice(0, max), `${sorted.length - max} more`] : sorted;
}

function dockerDaemonStep({ facts, desired, projects }: SetupContext): HostStep {
  const title = "Docker daemon settings: log rotation, no-new-privileges, live-restore";
  const params = { path: "/etc/docker/daemon.json" };
  if (facts.dockerDaemonJson === "opscrew") {
    return step("docker-daemon", title, "in-place", params, "Already set.");
  }
  if (facts.dockerDaemonJson === "other") {
    return step(
      "docker-daemon",
      title,
      "in-place",
      params,
      "This server already has its own /etc/docker/daemon.json, so OpsCrew kept your Docker settings and changes nothing there.",
    );
  }
  // Settings given as dockerd flags would clash with the same keys in daemon.json (Docker then
  // refuses to start), and live-restore cannot be used in Swarm mode: those are the user's own.
  if (facts.docker.daemonFlags.length > 0 || facts.docker.swarm) {
    return step(
      "docker-daemon",
      title,
      "in-place",
      params,
      facts.docker.swarm
        ? "This server is part of a Docker Swarm, which does not allow live-restore, so OpsCrew kept your Docker settings and writes no daemon.json."
        : `Docker is started with its own settings (${facts.docker.daemonFlags.join(", ")}), so OpsCrew kept your Docker settings and writes no daemon.json.`,
    );
  }
  // A stopped dockerd hides its containers (inspection never starts it): the user's are unknown.
  if (facts.docker.kind !== "absent" && !facts.docker.running) {
    return step(
      "docker-daemon",
      title,
      "in-place",
      params,
      "Docker is installed but not running, so OpsCrew cannot see whether containers it did not create are on this server, and leaves Docker's daemon settings alone. Start Docker (sudo systemctl start docker) and run opscrew provision again to let OpsCrew decide.",
    );
  }
  // Daemon-wide defaults would change how the user's own containers log and run once they are
  // created again; OpsCrew's services set log rotation and no-new-privileges in their Compose files.
  const others = usersContainers(facts, new Set([...projects, desired.app]));
  if (others.length > 0) {
    return step(
      "docker-daemon",
      title,
      "in-place",
      params,
      `This server runs containers OpsCrew did not create (${others.join(", ")}), so OpsCrew leaves Docker's daemon settings alone and writes no daemon.json: your containers keep their behaviour. OpsCrew's own services set log rotation and no-new-privileges in their Compose files instead.`,
    );
  }
  const busy = facts.containers.some((container) => container.running);
  return step(
    "docker-daemon",
    `Write /etc/docker/daemon.json: ${title.slice("Docker daemon settings: ".length)}`,
    "change",
    params,
    busy
      ? "The same settings as on servers OpsCrew creates. Docker reloads them without restarting your running containers; log rotation and no-new-privileges apply to containers created after Docker's next restart."
      : "The same settings as on servers OpsCrew creates; Docker restarts once to apply them (no containers are running).",
  );
}

function fail2banStep({ facts, desired }: SetupContext): HostStep {
  const ports = realSshPorts(facts, desired);
  const params = { sshPorts: ports.join(" "), install: !facts.packages.fail2ban };
  const title = `Brute-force protection: fail2ban jail for SSH (port ${ports.join(", ")})`;
  const f2b = facts.fail2ban;
  if (f2b.active && f2b.jail?.trim() === fail2banJail(ports).trim()) {
    return step("fail2ban", title, "in-place", params, "Already running.");
  }
  if (f2b.active && f2b.sshdJail && f2b.jail === null) {
    return step(
      "fail2ban",
      title,
      "in-place",
      params,
      "fail2ban already guards SSH on this server with your own settings, so OpsCrew leaves them alone.",
    );
  }
  return step(
    "fail2ban",
    title,
    "change",
    params,
    `${params.install ? "Installs fail2ban and adds" : "Adds"} ${FAIL2BAN_JAIL_PATH}: 5 failed logins ban an address for an hour (read from the systemd journal).`,
  );
}

/** A deploy user exists that OpsCrew did not create (OpsCrew never takes it over). */
function foreignDeployUser(facts: HostFacts): boolean {
  return facts.deployUser !== null && setupEntry(facts, "deploy-user")?.previous.existed !== false;
}

/** What deploys the app of `repositoryUrl`, in texts: GitHub Actions, or its Git host's pipeline. */
function pipelineOf(repositoryUrl: string | undefined, elsewhere: string): string {
  const onGitHub = repositoryUrl === undefined || /^https:\/\/github\.com\//i.test(repositoryUrl);
  return onGitHub ? "GitHub Actions" : elsewhere;
}

/** {@link pipelineOf} in a text that doesn't name the app. */
const REPOSITORY_PIPELINE = "the repository's pipeline";
/** {@link pipelineOf} at the start of a text that names the app. */
const ITS_PIPELINE = "The pipeline of its repository";

function deployUserStep(
  { facts, found, findings }: MachineContext,
  repositoryUrl: string,
): HostStep {
  const params = { user: "deploy" };
  const existing = facts.deployUser;
  if (existing === null) {
    return step(
      "deploy-user",
      "Create the deploy user with Docker access",
      "change",
      params,
      `${pipelineOf(repositoryUrl, "The repository's pipeline")} deploys as this non-root user; it gets no password and joins the docker group.`,
    );
  }
  if (foreignDeployUser(facts)) {
    found.push(findings.deployUserExists());
    return step(
      "deploy-user",
      TITLES.deployUser,
      "blocked",
      params,
      "A deploy user exists that OpsCrew did not create.",
    );
  }
  if (existing.groups.includes("docker")) {
    return step("deploy-user", TITLES.deployUser, "in-place", params, "Already there.");
  }
  return step(
    "deploy-user",
    "Give the deploy user Docker access",
    "change",
    params,
    "The deploy user is not in the docker group.",
  );
}

/** Each key once, sorted: the deploy user's authorized_keys as OpsCrew writes it. */
function keyList(keys: readonly string[]): string[] {
  return [...new Set(keys.filter((key) => key !== ""))].sort();
}

/**
 * The app's own deploy keys (`own`: its current one, and during a rotation the old one beside
 * it): the deploy user's authorized_keys holds exactly the deploy keys of the apps on the server,
 * so an app's old key stops working once it is no longer listed.
 */
function deployKeyStep({ facts, desired, others }: SetupContext, own: readonly string[]): HostStep {
  const keys = keyList([...own, ...others.map((record) => record.deployKey)]);
  const params = { user: desired.deploy.user, keys: keys.join("\n") };
  const title = `Authorize the deploy key of "${desired.app}" for the deploy user`;
  if (foreignDeployUser(facts)) {
    return step("deploy-key", title, "blocked", params, "The deploy user is not OpsCrew's.");
  }
  const current = facts.deployUser?.keys ?? [];
  if (current.join("\n") === params.keys) {
    return step("deploy-key", title, "in-place", params, "Already authorized.");
  }
  const hasKey = current.some((line) => keyId(line) === keyId(desired.deploy.publicKey));
  const revoked = current.some((line) => !keys.includes(line));
  const reason = [
    hasKey
      ? ""
      : `${pipelineOf(desired.repositoryUrl, ITS_PIPELINE)} deploys "${desired.app}" as the deploy user with this key.`,
    own.length > 1
      ? "The app's old deploy key stays beside it until a deploy with the new one passed."
      : "",
    revoked
      ? "authorized_keys then holds exactly the deploy keys of the apps on this server, so any other key (an old deploy key too) stops working."
      : "",
    others.length > 0 ? `The deploy keys of ${quoted(others)} stay.` : "",
  ];
  return step("deploy-key", title, "change", params, reason.filter(Boolean).join(" "));
}

/** OpenSSH `version` (`9.6`) is `major.minor` or later; false when the version is unknown. */
function opensshAtLeast(version: string | null, major: number, minor: number): boolean {
  if (version === null) return false;
  const [have = 0, haveMinor = 0] = version.split(".").map(Number);
  return have > major || (have === major && haveMinor >= minor);
}

/**
 * The sshd step's algorithm parameters (research R8) for OpenSSH `version`, and what the plan says
 * about them. Host keys are never regenerated: the ECDSA one stays offered when it is the key the
 * project pinned. The user-key types stay as they are: other accounts may use ECDSA or FIDO keys.
 */
function sshdAlgorithms(
  version: string | null,
  desired: Pick<DesiredHost, "hostKeyType">,
): {
  params: { moduliFile: boolean; ecdsaHostKey?: EcdsaHostKeyType };
  text: string;
} {
  const moduliFile = opensshAtLeast(version, 8, 6);
  const ecdsa = desired.hostKeyType.startsWith("ecdsa-")
    ? (desired.hostKeyType as EcdsaHostKeyType)
    : undefined;
  const openssh =
    version === null ? "OpenSSH of a version OpsCrew could not read" : `OpenSSH ${version}`;
  const text = [
    `SSH then offers only modern key exchanges, ciphers and MACs, and only the ED25519 and RSA host keys${ecdsa ? " and the ECDSA one" : ""} (none is regenerated, so their fingerprints stay). The key types and sizes users log in with are left as they are, so other accounts' keys keep working.`,
    moduliFile
      ? `sshd reads only the Diffie-Hellman groups of 3072 bits and more, from ${SSHD_MODULI_FILE} (ModuliFile); /etc/ssh/moduli itself is never changed.`
      : `The Diffie-Hellman groups stay as they are: ${openssh} has no ModuliFile (it needs 8.6).`,
    ...(ecdsa
      ? [
          "The ECDSA host key stays because it is the one this project pinned (its known_hosts and the deploy secrets hold it), and without it OpsCrew and the deploys could no longer connect; ssh-audit's policy reports it.",
        ]
      : []),
  ].join(" ");
  return {
    params: { moduliFile, ...(ecdsa ? { ecdsaHostKey: ecdsa } : {}) },
    text,
  };
}

/** What the sshd step reads: a server's setup context, or a runner machine's ({@link runnerSshdStep}). */
type SshdContext = MachineContext &
  Pick<SetupContext, "others"> & {
    desired: Pick<DesiredHost, "admin" | "hostKeyType" | "disablePasswords">;
  };

/**
 * The SSH hardening step. `onServer`: on a server (not a runner machine, whose deploy user only
 * runs the runners) the deploy user logs in over SSH, so sshd must let it in, and the user may
 * choose to keep password logins (`DesiredHost.disablePasswords`).
 */
function sshdStep(
  { facts, desired, found, findings, others }: SshdContext,
  onServer = true,
): HostStep {
  const deployLogin = onServer;
  const sshd = facts.sshd;
  const permitRootLogin = desired.admin.isRoot ? "prohibit-password" : "no";
  const rootText = desired.admin.isRoot
    ? "root keeps key-only logins (you connect as root; the stricter option is a sudo user and no root login)"
    : "root cannot log in over SSH";
  if (sshd === null) {
    found.push(findings.sshdUnreadable());
    return step("sshd", TITLES.sshd, "blocked", { permitRootLogin }, "sshd -T failed.");
  }
  const algorithms = sshdAlgorithms(sshd.version, desired);
  const blockedBy = deployLogin ? deployBlockedBy(sshd) : null;
  if (blockedBy !== null) found.push(findings.sshdDeploysBlocked(blockedBy));
  // The other apps' setup chose these settings; this app never weakens or changes them.
  if (others.length > 0 && sshd.dropIn?.startsWith(SSHD_HEADER) && !facts.pendingUndo.sshd) {
    return step(
      "sshd",
      TITLES.sshd,
      "in-place",
      {
        permitRootLogin: sshd.permitRootLogin,
        disablePasswords: !sshd.passwordAuthentication,
        kbdInteractiveOff: !sshd.kbdInteractiveAuthentication,
        ...algorithms.params,
      },
      `SSH is already hardened for ${quoted(others)}; OpsCrew leaves it as it is.`,
    );
  }

  const lacking = facts.loginUsers
    .filter((user) => user.uid !== 0 && user.password && !user.keys)
    .map((user) => user.name);
  // Directory users (SSSD, LDAP, Kerberos, Winbind) have passwords and keys OpsCrew cannot see.
  const directory = facts.directoryLogins;
  let disablePasswords: boolean;
  if (lacking.length === 0 && directory.length === 0) disablePasswords = true;
  else if (desired.disablePasswords !== undefined) disablePasswords = desired.disablePasswords;
  else {
    if (lacking.length > 0) found.push(findings.passwordUsersWithoutKeys(lacking, onServer));
    if (directory.length > 0) found.push(findings.directoryLogins(directory, onServer));
    return step(
      "sshd",
      TITLES.sshd,
      "blocked",
      { permitRootLogin },
      `${
        lacking.length > 0
          ? `${lacking.join(", ")} log${lacking.length === 1 ? "s" : ""} in with a password and no SSH key`
          : "Users from a directory service may log in with passwords"
      }; password logins stay as they are${onServer ? " until you choose" : ""}.`,
    );
  }
  const kbdInteractiveOff = disablePasswords && sshd.authenticationMethods === "any";
  const params = { permitRootLogin, disablePasswords, kbdInteractiveOff, ...algorithms.params };
  const why = [
    ...(lacking.length > 0
      ? [`${lacking.join(", ")} log${lacking.length === 1 ? "s" : ""} in with a password`]
      : []),
    ...(directory.length > 0 ? ["users may come from a directory service"] : []),
  ];
  const passwordText = disablePasswords
    ? "password logins off"
    : `password logins left as they are (you chose to keep them${why.length > 0 ? `; ${why.join("; ")}` : ""})`;
  // OpsCrew's drop-in must be there too: drift and `opscrew secure` read it.
  const inPlace =
    sshd.permitRootLogin === permitRootLogin &&
    (!disablePasswords || !sshd.passwordAuthentication) &&
    (!kbdInteractiveOff || !sshd.kbdInteractiveAuthentication) &&
    sshd.dropIn?.trim() === sshdDropIn(params).trim() &&
    !facts.pendingUndo.sshd;
  if (inPlace) {
    return step(
      "sshd",
      `SSH: ${passwordText}, ${rootText}, modern algorithms only`,
      "in-place",
      params,
      "Already set.",
    );
  }
  if (!sshd.dropInIncluded) {
    found.push(findings.sshdNoInclude());
    return step("sshd", TITLES.sshd, "blocked", params, "The sshd drop-in directory is not read.");
  }
  return step(
    "sshd",
    `Harden SSH: ${passwordText}, ${rootText}, modern algorithms only`,
    "change",
    params,
    `OpsCrew writes /etc/ssh/sshd_config.d/10-opscrew.conf, checks it with sshd -t and reloads SSH. ${algorithms.text} The server undoes the change on its own unless ${deployLogin ? `new logins as deploy and as ${desired.admin.user} work` : `a new login as ${desired.admin.user} works`} afterwards. AllowUsers is never set.`,
  );
}

/**
 * A runner machine's SSH hardening (`harden.ssh`): the server's sshd step for OpsCrew's login,
 * with root logins off. Blocked while OpsCrew connects as root, which that would lock out; a
 * login with a password and no SSH key blocks it as on a server.
 */
function runnerSshdStep(ctx: MachineContext, hostKeyType: DesiredHost["hostKeyType"]): HostStep {
  if (ctx.facts.privilege === "root") {
    ctx.found.push(ctx.findings.rootLoginHardened());
    return step(
      "sshd",
      TITLES.sshd,
      "blocked",
      { permitRootLogin: "no" },
      "OpsCrew logs in as root.",
    );
  }
  const others = otherActiveApps(ctx.facts.apps, "");
  const desired = { admin: { user: ctx.facts.user, isRoot: false }, hostKeyType };
  return sshdStep({ ...ctx, others, desired }, false);
}

/** Undoes the sshd step: the SSH settings file from before OpsCrew back, or none. */
function sshdRemoval(facts: HostFacts, params: HostStep["params"]): HostStep {
  const ours = facts.sshd?.dropIn?.startsWith("# Managed by OpsCrew") ?? false;
  return step(
    "sshd",
    setupEntry(facts, "sshd")?.previous.dropIn === "present"
      ? "Put back the SSH settings file that was there before OpsCrew, and remove OpsCrew's moduli file (moduli.opscrew)"
      : "Remove OpsCrew's SSH settings file (10-opscrew.conf) and its moduli file (moduli.opscrew)",
    ours || facts.pendingUndo.sshd ? "change" : "in-place",
    params,
    "The server undoes this on its own unless new logins still work afterwards.",
  );
}

/** Whether OpsCrew's SSH firewall (its table, rules file or unit) is on the machine. */
function sshFirewallPresent(facts: HostFacts): boolean {
  const { table, files } = facts.sshFirewall;
  return table !== null || files.rules !== null || files.unit !== null;
}

/** Removes OpsCrew's SSH firewall: its table, unit and rules file. */
function sshFirewallRemoval(): HostStep {
  return step(
    "ssh-firewall",
    TITLES.removeSshFirewall,
    "change",
    { remove: true },
    `OpsCrew deletes its own nftables table ${SSH_FIREWALL_TABLE}, ${SSH_FIREWALL_SERVICE} and ${SSH_FIREWALL_RULES}; every other table, rule and default policy stays as it is.`,
  );
}

/**
 * The ports sshd listens on as its settings say (its `ListenAddress` ports, else its `Port`s),
 * and the one OpsCrew's connection reaches (systemd's ssh.socket may listen there instead);
 * null when sshd's settings could not be read.
 */
function runnerSshPorts(facts: HostFacts): number[] | null {
  if (facts.sshd === null) return null;
  const { listenPorts, ports } = facts.sshd;
  const all = new Set(listenPorts.length > 0 ? listenPorts : ports);
  if (facts.sshClient !== null) all.add(facts.sshClient.port);
  return [...all].sort((a, b) => a - b);
}

/**
 * A runner machine's SSH firewall (`harden.firewall`): OpsCrew's own nftables table that lets
 * only `sshFrom` reach the ports SSH listens on, applied under the automatic undo. Blocked
 * without `nft`, when those ports are unknown, and when the address OpsCrew connects from is
 * unknown or not among the sources (the firewall would lock it out). With `installNft` (a server
 * at home) a missing `nft` is installed first instead.
 */
function sshFirewallStep(
  { facts, found, findings }: MachineContext,
  sshFrom: readonly string[],
  installNft = false,
): HostStep {
  const sources = sshSources(sshFrom);
  const ports = runnerSshPorts(facts);
  const blocked = (finding: HostFinding, reason: string) => {
    found.push(finding);
    return step(
      "ssh-firewall",
      `SSH firewall: SSH only from ${listText(sources)}`,
      "blocked",
      { sources: sources.join(" ") },
      reason,
    );
  };
  const firewall = facts.sshFirewall;
  const install = !firewall.nft && installNft;
  if (!firewall.nft && !install) return blocked(findings.noNft(), "nft is not installed.");
  if (ports === null) return blocked(findings.sshPortsUnknown(), "SSH's ports are unknown.");
  const title = `SSH firewall: ${sshPortsText(ports)} only from ${listText(sources)}`;
  const params = { sources: sources.join(" "), ports: ports.join(" ") };
  const hashes = sshFirewallFileHashes({ sources, ports });
  if (
    firewall.table === sshFirewallListing({ sources, ports }) &&
    firewall.files.rules === hashes.rules &&
    firewall.files.unit === hashes.unit &&
    firewall.enabled &&
    !facts.pendingUndo.sshFirewall
  ) {
    return step("ssh-firewall", title, "in-place", params, "Already set.");
  }
  const from = facts.sshClient === null ? null : canonicalSshSource(facts.sshClient.address);
  if (from === null || from.includes("/")) {
    return blocked(findings.sshClientUnknown(), "OpsCrew's own address is unknown.");
  }
  if (!sources.some((source) => networkHolds(source, from))) {
    return blocked(
      findings.sshFromLocksOut(from, sources),
      `OpsCrew connects from ${from}, which the sources leave out.`,
    );
  }
  return step(
    "ssh-firewall",
    title,
    "change",
    { ...params, from, ...(install ? { install: "nftables" } : {}) },
    `${install ? "OpsCrew installs nftables (the nft command) first. " : ""}OpsCrew adds its own nftables table ${SSH_FIREWALL_TABLE}, whose input chain accepts SSH (TCP ${sshPortsText(ports)}, where sshd listens) from these sources and drops other traffic to ${ports.length === 1 ? "that port" : "those ports"}, over IPv4 and IPv6. No other port, rule, table or default policy changes: ufw, firewalld and your own nftables tables stay as they are. OpsCrew applies it from ${from}, which the sources let in, and changes nothing if it then connects from another address. The machine undoes the change on its own unless a new login works afterwards. ${SSH_FIREWALL_SERVICE} loads the table at boot from ${SSH_FIREWALL_RULES}.`,
  );
}

/**
 * A server's `ssh-firewall` step, only when the desired host has `sshFrom` (a server at home,
 * where a missing `nft` is installed). Shared: while other apps are on the server, OpsCrew's
 * SSH firewall that is there stays as it is, and its reason says so when this app's sources
 * differ from the table's (without naming any address). Without `sshFrom` an app that leaves
 * home removes OpsCrew's SSH firewall when no other app record on the server has `home` (in
 * public mode it would block GitHub's deploys over SSH); otherwise there is no step, and
 * `planUndo` removes the firewall.
 */
function serverSshFirewallStep(ctx: SetupContext): HostStep | undefined {
  const { facts, desired, others } = ctx;
  if (desired.sshFrom === undefined) {
    const otherHome = readableRecords(facts.apps).some(
      (record) => record.app !== desired.app && record.home !== undefined,
    );
    return sshFirewallPresent(facts) && !otherHome ? sshFirewallRemoval() : undefined;
  }
  if (others.length > 0 && sshFirewallPresent(facts) && !facts.pendingUndo.sshFirewall) {
    const table = facts.sshFirewall.table;
    // The table's sources, from its accept rules (`ip saddr <source> tcp dport <port> accept`).
    const allowed = (table ?? "")
      .split("|")
      .flatMap((line) => /^ip6? saddr (\S+) tcp dport \d+ accept$/.exec(line)?.[1] ?? []);
    const differs = table !== null && !sameList([...new Set(allowed)], sshSources(desired.sshFrom));
    return step(
      "ssh-firewall",
      "SSH firewall",
      "in-place",
      {},
      `OpsCrew's SSH firewall is already set for ${quoted(others)}; OpsCrew leaves it as it is.${differs ? ` The networks you named for "${desired.app}" differ from the ones SSH already allows: the SSH firewall keeps the ones it has.` : ""}`,
    );
  }
  return sshFirewallStep(ctx, desired.sshFrom, desired.home !== undefined);
}

/**
 * Every port SSH really answers on: what `sshd -T` reports, ports sshd itself listens on, and
 * the port the user connects to when systemd's ssh.socket listens there (Ubuntu 24.04 and later
 * can move the socket without sshd -T knowing).
 */
function realSshPorts(facts: HostFacts, desired: DesiredHost): number[] {
  const ports = new Set(facts.sshd?.ports ?? []);
  for (const listener of facts.listeners) {
    if (listener.proto !== "tcp") continue;
    if (listener.process === "sshd") ports.add(listener.port);
    if (listener.process === "systemd" && listener.port === desired.sshPort)
      ports.add(listener.port);
  }
  if (ports.size === 0) ports.add(desired.sshPort);
  return [...ports].sort((a, b) => a - b);
}

/** TCP SSH ports the server listens on, from inspected facts (used when no DesiredHost exists). */
function serverSshPorts(facts: HostFacts): number[] {
  const ports = new Set(facts.sshd?.ports ?? []);
  for (const listener of facts.listeners) {
    if (listener.proto === "tcp" && listener.process === "sshd") ports.add(listener.port);
  }
  if (ports.size === 0) ports.add(22);
  return [...ports].sort((a, b) => a - b);
}

/** Beszel's hub's TCP port on a server (its agent's and Alloy's are in `constants`). */
const BESZEL_HUB_PORT = 8090;

/**
 * Checks declared extra public ports (`app.publicPorts`, feature 067) against facts only the
 * server can show: its actual SSH port(s), other OpsCrew apps' public ports on a shared server,
 * WireGuard UDP ports of OpsCrew private networks (`wg-opscrew<k>`), installed monitoring /
 * add-on ports (Beszel, Alloy, Portainer, tunnel), other containers' published host ports, and
 * listeners already bound on the server.
 */
function publicPortHostFindings(
  facts: HostFacts,
  wantedPublicPorts: readonly string[],
  ctx: {
    app: string;
    sshPorts: readonly number[];
    /** Only for a native game. Even a container from this project is then a different owner. */
    linuxGsmPorts?: readonly string[] | undefined;
    wireguardPort?: number | undefined;
    checkOtherApps?: boolean | undefined;
  },
  findings: HostFindings,
): HostFinding[] {
  if (wantedPublicPorts.length === 0) return [];
  const out: HostFinding[] = [];
  const wgPorts = new Set<number>();
  if (ctx.wireguardPort !== undefined) wgPorts.add(ctx.wireguardPort);
  for (const rule of facts.firewall.ufwRules) {
    if (rule.comment !== UFW_NETWORK_COMMENT) continue;
    const match = /^allow (\d{1,5})\/udp$/.exec(rule.rule);
    if (match) wgPorts.add(Number(match[1]));
  }
  const addonPorts = new Map<string, string>();
  if (facts.addons.beszel.installed || facts.addons.beszel.running) {
    addonPorts.set(`${BESZEL_AGENT_PORT}/tcp`, "Beszel's monitoring agent");
    addonPorts.set(`${BESZEL_HUB_PORT}/tcp`, "Beszel's monitoring hub");
  }
  if (facts.addons.alloy.installed || facts.addons.alloy.running) {
    addonPorts.set(`${ALLOY_HTTP_PORT}/tcp`, "Grafana Alloy's monitoring agent");
  }
  if (facts.portainer.installed || facts.portainer.running) {
    addonPorts.set(`${PORTAINER_PORT}/tcp`, "Portainer");
  }
  if (facts.tunnels.some((tunnel) => tunnel.installed || tunnel.running)) {
    addonPorts.set(`${TUNNEL_APP_PORT}/tcp`, "OpsCrew's Cloudflare Tunnel connector");
  }
  const otherApps = ctx.checkOtherApps === true ? otherActiveApps(facts.apps, ctx.app) : [];
  for (const spec of wantedPublicPorts) {
    const [portText, proto] = spec.split("/") as [string, "tcp" | "udp"];
    const port = Number(portText);
    if (proto === "tcp" && ctx.sshPorts.includes(port)) {
      out.push(findings.publicPortConflict(spec, "SSH listens on this port on this server"));
      continue;
    }
    if (proto === "udp" && wgPorts.has(port)) {
      out.push(
        findings.publicPortConflict(
          spec,
          "an OpsCrew WireGuard private network on this server uses this UDP port",
        ),
      );
      continue;
    }
    const addon = addonPorts.get(spec);
    if (addon !== undefined) {
      out.push(findings.publicPortConflict(spec, `${addon} uses this port on this server`));
      continue;
    }
    const otherApp = otherApps.find((record) => record.publicPorts?.includes(spec));
    if (otherApp !== undefined) {
      out.push(findings.publicPortTaken(otherApp.app, [spec]));
      continue;
    }
    const otherGame = otherApps.find((record) => record.loopbackPorts?.includes(spec));
    if (otherGame !== undefined) {
      out.push(findings.gamePortTaken(otherGame.app, [spec]));
      continue;
    }
    const otherContainer = facts.containers.find(
      (container) =>
        (ctx.linuxGsmPorts !== undefined || container.project !== ctx.app) &&
        publishesHostPort(container.ports, port, proto),
    );
    if (otherContainer !== undefined) {
      out.push(
        findings.publicPortConflict(
          spec,
          `the container ${otherContainer.name} already publishes this port`,
        ),
      );
      continue;
    }
    const ownPublishes = facts.containers.some(
      (container) =>
        container.project === ctx.app && publishesHostPort(container.ports, port, proto),
    );
    const listener = facts.listeners.find(
      (item) =>
        item.proto === proto &&
        item.port === port &&
        !(item.linuxGsmApp === ctx.app && ctx.linuxGsmPorts?.includes(spec)) &&
        !(item.process === "docker-proxy" && ownPublishes),
    );
    if (listener !== undefined) {
      const who =
        listener.process === "docker-proxy"
          ? "a Docker container"
          : listener.process || "another program";
      out.push(
        findings.publicPortConflict(
          spec,
          `${who} is already listening on this port on this server`,
        ),
      );
    }
  }
  return out;
}

/** The `opscrew-public-port` rules on the server, as `<port>/<protocol>`, in their order. */
function ownPublicPortRules(facts: HostFacts): string[] {
  return facts.firewall.ufwRules
    .filter((rule) => rule.comment === UFW_PUBLIC_PORT_COMMENT)
    .map((rule) => /^allow (\d{1,5}\/(?:tcp|udp))$/.exec(rule.rule)?.[1])
    .filter((spec): spec is string => spec !== undefined);
}

/** The `opscrew-web` rules on the server, as `<port>/<protocol>`, in their order. */
function ownWebRules(facts: HostFacts): string[] {
  return facts.firewall.ufwRules
    .filter((rule) => rule.comment === UFW_WEB_COMMENT)
    .map((rule) => /^allow (\d{1,5}\/(?:tcp|udp))$/.exec(rule.rule)?.[1])
    .filter((spec): spec is string => spec !== undefined);
}

/** Why OpsCrew's web rules stay while `users` ({@link webPortUsers}) listen on the web ports. */
function webRulesStay(users: readonly string[]): string {
  const one = users.length === 1;
  return `OpsCrew's rules for the web ports stay: ${listText(users)} ${one ? "isn't" : "aren't"} OpsCrew's, and ${one ? "its" : "their"} visitors need them.`;
}

function ufwStep({ facts, desired, own, others, found, findings }: SetupContext): HostStep {
  const sshPorts = realSshPorts(facts, desired);
  const web = desired.access === "public";
  // `opens` adds OpsCrew's web rules: never for an app with no web.
  const opens = web && desired.web !== false;
  const webRulesHere = ownWebRules(facts);
  // `keepsWeb` keeps them: for an app with no website, while another app's needs them (108); one
  // beside no such app removes what a website left, unless something that isn't OpsCrew's listens
  // on the web ports, such as the user's own web server.
  const webUsers =
    webOf(desired) === false && webRulesHere.length > 0 && !others.some(usesWebPorts)
      ? webPortUsers(facts, opscrewProjects(facts))
      : [];
  const kept = webUsers.length > 0 ? webRulesStay(webUsers) : undefined;
  const keepsWeb =
    opens ||
    kept !== undefined ||
    (webOf(desired) === false && others.some(usesWebPorts)) ||
    (web && (webOf(desired) !== false || webRulesHere.length === 0));
  const wantedPublicPorts = desired.publicPorts ?? [];
  const wantedPublicSet = new Set(wantedPublicPorts);
  const portText = sshPorts.join(", ");
  const baseAllowed = opens ? `SSH (port ${portText}), HTTP and HTTPS` : `SSH (port ${portText})`;
  const allowed =
    wantedPublicPorts.length > 0
      ? `${baseAllowed}, and public ${plural(wantedPublicPorts.length, "port")} ${wantedPublicPorts.join(", ")}`
      : baseAllowed;
  const covering = (port: number, proto: "tcp" | "udp") =>
    facts.firewall.ufwRules
      .map((rule) => ({ rule: rule.rule, ...ufwRuleCovers(rule.rule, port, proto) }))
      .filter((coverage) => coverage.covers);
  const notes: string[] = [];
  // An existing allow/limit rule for the SSH port counts. In tunnel mode any covering rule is
  // enough (the tunnel reaches SSH on localhost), and so it is with public SSH closed (SSH answers
  // on the private network's interface, whose rule counts); in public mode the pipeline connects
  // from changing addresses, so the port must be open to every address.
  const anyRule = !web || desired.publicSsh === false;
  const sshRulePorts = sshPorts.filter((port) => {
    const rules = covering(port, "tcp");
    if (anyRule) return rules.length === 0;
    const open = rules.filter((rule) => !rule.limitedSource);
    if (open.length === 0 && rules.length > 0) {
      notes.push(
        `Your firewall lets SSH (port ${port}) in only from some addresses (${rules.map((rule) => rule.rule).join("; ")}); OpsCrew's rule opens it to every address, because ${pipelineOf(desired.repositoryUrl, REPOSITORY_PIPELINE)} deploys over SSH from changing addresses.`,
      );
    }
    if (open.length > 0 && open.every((rule) => rule.rateLimited)) {
      notes.push(
        `Your "limit" rule rate-limits SSH on port ${port} (6 connections in 30 seconds per address); a deploy opens several SSH connections in a row.`,
      );
    }
    return open.length === 0;
  });
  const webRules = opens
    ? WEB_RULES.filter((rule) => {
        const [port, proto] = rule.split("/") as [string, "tcp" | "udp"];
        return !covering(Number(port), proto).some((coverage) => !coverage.limitedSource);
      })
    : [];
  const publicPortAdd = wantedPublicPorts.filter((rule) => {
    const [port, proto] = rule.split("/") as [string, "tcp" | "udp"];
    return !covering(Number(port), proto).some((coverage) => !coverage.limitedSource);
  });
  // A stale `opscrew-public-port` rule goes unless another active app's record lists its port
  // (feature 094: also while other apps share the server; with none, as before).
  const othersPorts = new Set(others.flatMap((other) => other.publicPorts ?? []));
  const stalePublicPorts = ownPublicPortRules(facts).filter(
    (spec) => !wantedPublicSet.has(spec) && !othersPorts.has(spec),
  );
  const enable = facts.firewall.ufw !== "active";
  // ufw is on but lets everything in: OpsCrew makes it deny incoming traffic by default. The key
  // is in the plan only then, so plans for servers whose ufw already denies keep their hash.
  const denyIncoming = !enable && facts.firewall.ufwDefaults?.incoming === "allow";
  const params = {
    sshPorts: sshPorts.join(" "),
    sshRulePorts: sshRulePorts.join(" "),
    webRules: webRules.join(" "),
    web: keepsWeb,
    enable,
    install: facts.firewall.ufw === "absent",
    ...(denyIncoming ? { denyIncoming } : {}),
    ...(publicPortAdd.length > 0 ? { publicPortAdd: publicPortAdd.join(" ") } : {}),
    ...(stalePublicPorts.length > 0 ? { publicPortRemove: stalePublicPorts.join(" ") } : {}),
  };
  if (facts.firewall.foreign.length > 0) {
    found.push(findings.otherFirewall(facts.firewall.foreign));
    return step("ufw", TITLES.ufw, "blocked", params, "Another firewall manages this server.");
  }
  // `own` matches both app name and project ID. Never claim a new port by unit alone.
  const recordedPorts = own?.state === "active" ? own.publicPorts : undefined;
  const publicPortConflicts = publicPortHostFindings(
    facts,
    wantedPublicPorts,
    {
      app: desired.app,
      sshPorts,
      linuxGsmPorts: desired.linuxGsm ? (recordedPorts ?? []) : undefined,
    },
    findings,
  );
  const sharedPublicPortConflict = others.some((other) =>
    (other.publicPorts ?? []).some((port) => wantedPublicSet.has(port)),
  );
  if (publicPortConflicts.length > 0 || sharedPublicPortConflict) {
    found.push(...publicPortConflicts);
    return step(
      "ufw",
      TITLES.ufw,
      "blocked",
      params,
      "One or more declared public ports conflict with ports already used on this server.",
    );
  }
  const rconNotes: string[] = [];
  if (desired.rconPort !== undefined) {
    const [port, proto] = desired.rconPort.split("/") as [string, "tcp" | "udp"];
    const networks = facts.wireguardInterfaces;
    const exposes = (rule: string) => ufwRuleExposes(rule, Number(port), proto, networks);
    // OpsCrew's own rule for a port the plan no longer has goes in this step.
    const rules = facts.firewall.ufwRules
      .map(({ rule }) => rule)
      .filter((rule) => !stalePublicPorts.some((spec) => rule === `allow ${spec}`));
    const open = rules.filter((rule) => exposes(rule) === "open");
    if (open.length > 0) {
      found.push(findings.rconPortOpen(desired.rconPort, open));
      return step("ufw", TITLES.ufw, "blocked", params, "RCON's port is open to everyone.");
    }
    const unknown = rules.filter((rule) => exposes(rule) === "unknown");
    if (unknown.length > 0) {
      rconNotes.push(
        `OpsCrew can't tell which ports ${unknown.length === 1 ? "this rule opens" : "these rules open"}: ${unknown.join("; ")}. Make sure that ${desired.rconPort}, where the game's RCON answers, isn't among them ("sudo ufw app info <name>" lists a profile's ports).`,
      );
    }
    // Without IPV6=yes ufw filters IPv4 alone, so nothing closes the port over IPv6.
    const ipv6 = facts.addresses.some((one) => one.family === "ipv6" && one.public);
    if (facts.firewall.ufwIpv6 === false && ipv6) {
      const listens = facts.listeners.some(
        (one) =>
          one.port === Number(port) &&
          one.proto === proto &&
          (one.address === "*" || one.address.startsWith("[")) &&
          !isLoopback(one.address),
      );
      if (listens) {
        found.push(findings.rconPortOpenOverIpv6(desired.rconPort));
        return step("ufw", TITLES.ufw, "blocked", params, "RCON's port is open over IPv6.");
      }
      rconNotes.push(
        `This server has a public IPv6 address, and ufw doesn't filter IPv6 (IPV6=no in /etc/default/ufw), so nothing there would close ${desired.rconPort}, where the game's RCON answers. Set IPV6=yes there and run "sudo ufw reload".`,
      );
    }
  }
  // The apps with a website share one access mode (see conflicts): web rules no app needs go.
  const staleWeb = keepsWeb ? [] : webRulesHere;
  const missing = [...sshRulePorts, ...webRules, ...publicPortAdd];
  if (
    !enable &&
    !denyIncoming &&
    missing.length === 0 &&
    staleWeb.length === 0 &&
    stalePublicPorts.length === 0
  ) {
    if (!facts.pendingUndo.ufw) {
      const title = `Firewall (ufw) allows ${allowed}`;
      return step(
        "ufw",
        kept === undefined ? title : `${title}. ${kept}`,
        "in-place",
        params,
        ["Already set.", ...rconNotes].join(" "),
      );
    }
  }
  if (enable || denyIncoming) {
    // A service an existing rule (or a declared public port this step opens) lets in is not cut off.
    const open = (port: number, proto: "tcp" | "udp") =>
      wantedPublicSet.has(`${port}/${proto}`) ||
      covering(port, proto).some((coverage) => !coverage.limitedSource);
    const blocked = wouldBlock(facts, sshPorts, opens, open);
    if (blocked.length > 0) {
      found.push(findings.ufwWouldBlock(blocked, denyIncoming));
      return step("ufw", TITLES.ufw, "blocked", params, "Other services would be cut off.");
    }
  }
  // A site that moves to a tunnel closes them too, which its access mode already says.
  const closes =
    staleWeb.length > 0 && webOf(desired) === false
      ? `the web ports (${staleWeb.join(", ")})`
      : undefined;
  const adds = enable || denyIncoming || missing.length > 0;
  const allows = enable
    ? `Turn on the ufw firewall: deny incoming traffic except ${allowed}`
    : denyIncoming
      ? `Make the ufw firewall deny incoming traffic except ${allowed}`
      : `Add ufw rules for ${allowed}`;
  const what =
    closes === undefined
      ? allows
      : adds
        ? `${allows}, and close ${closes}`
        : `Close ${closes} in ufw`;
  const extra = opens
    ? ""
    : kept !== undefined
      ? ` ${kept}`
      : web
        ? staleWeb.length > 0
          ? " OpsCrew's rules for the web ports go: no app on this server needs them."
          : " No web ports are opened: this server runs only the app's services."
        : " No web ports are opened: the app is served through the Cloudflare Tunnel.";
  const lead = denyIncoming
    ? `ufw is on, but it lets everything in: its default policy for incoming traffic is "allow", so only connections a rule denies are stopped. OpsCrew makes sure the SSH rule for the port sshd really uses is there first (existing rules for it are kept and count), then sets the default to deny incoming; the server puts "allow" back on its own unless new logins work afterwards. The old default is recorded, so undoing OpsCrew's host changes (opscrew destroy --undo-host) puts it back too.`
    : `${params.install ? "ufw is installed first. " : ""}The SSH rule for the port sshd really uses is added before anything else (existing rules for it are kept and count); the server turns the firewall back off on its own unless new logins work afterwards.`;
  return step(
    "ufw",
    what,
    "change",
    params,
    `${lead} Rules are marked "${UFW_SSH_COMMENT}"/"${UFW_WEB_COMMENT}" so only OpsCrew's own rules are ever removed.${extra}${[...notes, ...rconNotes].map((note) => ` ${note}`).join("")}`,
  );
}

/** OpsCrew's web filter is (partly) on the server: a file, its chain, a jump to it or its table. */
function webFilterPresent(facts: HostFacts): boolean {
  const { files, rules4, table6 } = facts.webFilter;
  return (
    files.script !== null ||
    files.unit !== null ||
    files.dropIn !== null ||
    files.nftDropIn !== undefined ||
    rules4.chain !== null ||
    rules4.dockerUser.jumps > 0 ||
    table6 !== undefined
  );
}

/**
 * Something listens on IPv6 on a web port, not on loopback (`ss` prints an IPv6 address in
 * brackets, and `*` for a socket on both families): after a switch back to IPv4 the edge's
 * docker-proxy does until the next deploy binds it to IPv4 alone.
 */
function listensOnIpv6Web(facts: HostFacts): boolean {
  return facts.listeners.some(
    ({ proto, port, address }) =>
      isWebPort(proto, port) &&
      (address === "*" || address.startsWith("[")) &&
      !isLoopback(address),
  );
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join(" ") === [...b].sort().join(" ");

/** The rules of one address family match `networks`, with OpsCrew's jumps first in DOCKER-USER. */
function webRulesMatch(rules: WebFilterRules, networks: readonly string[]): boolean {
  const chain = rules.chain;
  if (chain === null) return false;
  return (
    chain.dropsRest &&
    chain.other === 0 &&
    sameList(chain.sources, networks) &&
    WEB_FILTER_PORTS.every((port) => rules.dockerUser.leading.includes(port))
  );
}

const TITLE_WEB_FILTER =
  "Let only Cloudflare reach the web ports (a filter in Docker's DOCKER-USER chain)";
/** What the web filter's removal does, in a setup that no longer wants it and in an undo. */
const WEB_FILTER_REMOVAL = `Docker first stops requiring the filter (it keeps running), then OpsCrew's rules in DOCKER-USER, its nftables table ${WEB_FILTER_TABLE} when there is one, its unit and its script are removed; your own rules stay.`;
const TITLE_WEB_FILTER_IPV6 = `Let only Cloudflare reach the web ports (a filter in Docker's DOCKER-USER chain for IPv4, OpsCrew's nftables table ${WEB_FILTER_TABLE} for IPv6)`;

/**
 * The `web-filter` step: behind Cloudflare's proxy (the user's explicit choice) only Cloudflare's
 * ranges reach the ports 80 and 443 Docker publishes, fail closed; otherwise a filter left from an
 * earlier setup is removed. No step when there is no filter and none is wanted, nor for an app
 * without a website while another app's is behind the filter (108): that app's plan owns it.
 */
function webFilterStep({
  facts,
  desired,
  others,
  found,
  findings,
}: SetupContext): HostStep | undefined {
  const wf = facts.webFilter;
  // The apps with a website share one access mode (see conflicts): no other app needs a filter
  // this app does not want.
  if (desired.webFilter === undefined) {
    if (!webFilterPresent(facts)) return undefined;
    if (webOf(desired) === false && others.some((other) => other.access === "web-filter")) {
      return undefined;
    }
    return step(
      "web-filter",
      TITLES.removeWebFilter,
      "change",
      { remove: true },
      `${webOf(desired) === false ? "No app on this server is" : "The site is no longer"} served directly behind Cloudflare's proxy. ${WEB_FILTER_REMOVAL}`,
    );
  }
  const ipv6 =
    desired.webFilter.ipv6 === undefined ? undefined : sortedIpv6Networks(desired.webFilter.ipv6);
  const ranges = { ipv4: sortedNetworks(desired.webFilter.ipv4), ...(ipv6 ? { ipv6 } : {}) };
  // Back to IPv4 alone: OpsCrew's IPv6 table goes, but only once nothing listens on IPv6 on the
  // web ports (the deploy after the switch binds the edge to IPv4 alone). Until then the IPv6
  // filter stays as it is (its script loads the table at boot, the ranges of the plan before).
  const left6 = ipv6 === undefined && wf.table6 !== undefined;
  const keepIpv6 = left6 && listensOnIpv6Web(facts);
  const removeIpv6 = left6 && !keepIpv6;
  // The IPv6 table needs nft; a home server without it gets nftables first (as its SSH firewall).
  const install = ipv6 !== undefined && !facts.sshFirewall.nft;
  const params = {
    ipv4: ranges.ipv4.join(" "),
    ...(ipv6 ? { ipv6: ipv6.join(" ") } : {}),
    ...(install ? { install: "nftables" } : {}),
    ...(removeIpv6 ? { removeIpv6: true } : {}),
  };
  const title = ipv6 ? TITLE_WEB_FILTER_IPV6 : TITLE_WEB_FILTER;
  const blocker =
    wf.backend === "nftables"
      ? findings.dockerNftables()
      : wf.backend === "off" || (facts.docker.running && !wf.rules4.dockerUser.exists)
        ? findings.dockerNoIptables()
        : undefined;
  if (blocker !== undefined) {
    found.push(blocker);
    return step("web-filter", title, "blocked", params, blocker.message);
  }
  const hashes = webFilterFileHashes(ranges);
  const table6 = ipv6 === undefined ? undefined : webFilterTable6Hash(ipv6);
  const rest =
    wf.files.unit === hashes.unit &&
    wf.files.dropIn === hashes.dropIn &&
    wf.files.nftDropIn === hashes.nftDropIn &&
    wf.enabled &&
    wf.active &&
    webRulesMatch(wf.rules4, ranges.ipv4);
  const kept = `OpsCrew's nftables table ${WEB_FILTER_TABLE} stays while something still listens on IPv6 on port 80 or 443 (the edge, until its next deploy binds it to IPv4 alone); the next run after that removes it.`;
  // While the IPv6 filter is kept, its script (which loads the table) is the one already there.
  if (keepIpv6 && rest && wf.files.script !== null) {
    return step("web-filter", title, "in-place", params, `Already set. ${kept}`);
  }
  if (rest && wf.files.script === hashes.script && wf.table6 === table6) {
    return step("web-filter", title, "in-place", params, "Already set.");
  }
  const lines = [
    ipv6
      ? `The site is served directly behind Cloudflare's proxy, over IPv4 and IPv6, so only Cloudflare's ${ranges.ipv4.length} IPv4 ranges and ${ipv6.length} IPv6 ranges as Cloudflare lists them today may open connections to the web ports (80 and 443) Docker publishes; everything else is dropped. The IPv4 filter sits in Docker's DOCKER-USER chain, because Docker's published ports bypass ufw; the IPv6 filter is OpsCrew's own nftables table ${WEB_FILTER_TABLE}, whose input and forward chains drop other IPv6 packets to those ports (not on the server itself, lo) and change nothing else.`
      : `The site is served directly behind Cloudflare's proxy, so only Cloudflare's ${ranges.ipv4.length} IPv4 ranges as Cloudflare lists them today may open connections to the web ports (80 and 443) Docker publishes; everything else is dropped. The filter sits in Docker's DOCKER-USER chain, because Docker's published ports bypass ufw. The site is published on IPv4 only (visitors still reach it over IPv6 through Cloudflare).`,
    `${WEB_FILTER_SERVICE} installs it at boot before Docker, and Docker requires it: if the filter cannot be installed, Docker does not start (fail closed). Docker is not restarted now; your own DOCKER-USER rules stay.`,
  ];
  if (install) lines.unshift("OpsCrew installs nftables (the nft command) first.");
  lines.push(
    `nftables.service flushes every table when it stops, restarts or reloads (with iptables-nft, iptables' rules too), so ${WEB_FILTER_SERVICE} follows it (a drop-in) and installs the filter again; restarting or reloading nftables.service restarts Docker too, so its own rules come back, and stopping it stops Docker.`,
  );
  if (wf.files.nftDropIn !== undefined && wf.files.nftDropIn !== hashes.nftDropIn) {
    lines.push(
      "The drop-in there is an older OpsCrew's or was edited, so it is written again: a reload now also lets Docker start again however often nftables reloads within a minute.",
    );
  }
  if (ipv6 && wf.files.script === hashes.script && wf.table6 !== table6) {
    lines.push(
      `OpsCrew's nftables table ${WEB_FILTER_TABLE} is not as OpsCrew set it up (missing, flushed or changed); it is loaded again.`,
    );
  }
  if (removeIpv6) {
    lines.push(
      `The site is no longer published on IPv6, so OpsCrew's nftables table ${WEB_FILTER_TABLE} is removed.`,
    );
  }
  if (keepIpv6) lines.push(kept);
  const current = wf.rules4.chain;
  if (current !== null) {
    const known = new Set(current.sources);
    const wanted = new Set(ranges.ipv4);
    const added = [...wanted].filter((net) => !known.has(net)).length;
    const removed = [...known].filter((net) => !wanted.has(net)).length;
    if (added > 0 || removed > 0) {
      lines.push(
        `Cloudflare's list changed since the filter was set up: ${plural(added, "new range")}, ${removed} no longer listed. The chain is replaced in one step, so nothing is unfiltered in between.`,
      );
    }
  }
  return step("web-filter", title, "change", params, lines.join(" "));
}

function upgradesStep({ facts }: SetupContext): HostStep {
  const params = { install: !facts.packages.unattendedUpgrades };
  if (facts.packages.unattendedUpgrades && facts.autoUpgrades && facts.autoUpgradesService) {
    return step("unattended-upgrades", TITLES.upgrades, "in-place", params, "Already on.");
  }
  return step(
    "unattended-upgrades",
    TITLES.upgrades,
    "change",
    params,
    `${params.install ? "Installs unattended-upgrades and turns" : "Turns"} on daily security updates in /etc/apt/apt.conf.d/21opscrew-auto-upgrades.`,
  );
}

/** `vm.max_map_count=262144` for each setting, sorted, space-separated (the step's parameter). */
function sysctlSettings(desired: DesiredHost): string {
  return Object.entries(desired.sysctl ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join(" ");
}

/**
 * The kernel settings the app's services need (`vm.max_map_count` for the search engines), when
 * it needs any: in place when the kernel uses each at least as high and OpsCrew's file in
 * /etc/sysctl.d keeps it after a restart. A higher value the server already has stays.
 */
function sysctlStep({ facts, desired }: SetupContext): HostStep | undefined {
  const settings = Object.entries(desired.sysctl ?? {}).map(([key, value]) => ({
    key,
    want: Number(value),
    live: facts.sysctl.live[key],
    file: facts.sysctl.file[key],
  }));
  if (settings.length === 0) return undefined;
  const params = { settings: sysctlSettings(desired) };
  const title = `Raise the kernel ${settings.length === 1 ? "setting" : "settings"} ${listText(settings.map((s) => `${s.key} to at least ${s.want}`))}`;
  const holds = (value: number | undefined, want: number) => value !== undefined && value >= want;
  if (settings.every((s) => holds(s.live, s.want) && holds(s.file, s.want))) {
    return step("sysctl", title, "in-place", params, "Already set.");
  }
  const higher = settings.filter((s) => holds(s.live, s.want) && s.live !== s.want);
  const kept =
    higher.length === 0
      ? ""
      : ` The server already uses ${listText(higher.map((s) => `${s.key} = ${s.live}`))}, which stays.`;
  return step(
    "sysctl",
    title,
    "change",
    params,
    `The app's search engine needs it. Writes ${SYSCTL_FILE}, so it stays after a restart, and applies it now.${kept}`,
  );
}

/**
 * Lets the app's deploys give the reverse proxy, or the app's public ports, a Docker network with
 * IPv6 on a server the user owns, since Docker then changes the whole server. No step on a server
 * without IPv6 to the internet.
 */
function ipv6ForwardingStep({ facts, desired }: SetupContext): HostStep | undefined {
  const { route, forwarding, approved } = facts.ipv6;
  if (desired.ipv6Forwarding !== true || !route) return undefined;
  const title = "Let Docker turn on IPv6 forwarding, so your app sees visitors' own IPv6 addresses";
  if (approved || forwarding) {
    return step(
      "ipv6-forwarding",
      title,
      "in-place",
      {},
      approved ? "Already allowed." : "IPv6 forwarding is already on.",
    );
  }
  return step(
    "ipv6-forwarding",
    title,
    "change",
    {},
    `The next deploy makes a Docker network with IPv6. With it, ${IPV6_FORWARDING_TEXT}: this server then forwards IPv6 traffic only for Docker. ufw's rules no longer apply over IPv6 to the ports Docker publishes there, as they never do over IPv4. Where the server would lose its own IPv6 address or route that way, the deploy leaves it off and says so. This step only writes ${IPV6_APPROVED_FILE}, which lets the deploy do it. You approve or decline this plan as a whole: declined, none of its steps run, and deploys leave Docker without IPv6, so your app sees an address of Docker's for visitors over IPv6.`,
  );
}

const deployOwned = (dir: HostFacts["dirs"][number] | undefined) =>
  dir?.kind === "dir" && dir.owner === "deploy" && dir.group === "deploy" && dir.mode === "750";

/** The folders the apps share: created once, by the first app. */
function runtimeStep({ facts, found, findings }: SetupContext): HostStep {
  const ours = setupEntry(facts, "runtime-dirs") !== undefined;
  const params = { owner: "deploy" };
  const dirs = facts.dirs.filter((dir) => (SHARED_DIRS as readonly string[]).includes(dir.path));
  const foreign = dirs.filter(
    (dir) => dir.kind === "link" || dir.kind === "other" || (dir.kind === "dir" && !ours),
  );
  if (foreign.length > 0) {
    found.push(findings.runtimeDirExists(foreign.map((dir) => dir.path)));
    return step(
      "runtime-dirs",
      TITLES.runtime,
      "blocked",
      params,
      "The directories already exist.",
    );
  }
  return dirs.every(deployOwned)
    ? step("runtime-dirs", TITLES.runtime, "in-place", params, "Already there.")
    : step(
        "runtime-dirs",
        TITLES.runtime,
        "change",
        params,
        `${EDGE_DIR} holds the shared edge (Caddy and kamal-proxy) the apps sit behind; each app gets its own folder in ${APPS_DIR} and ${DATA_DIR}.`,
      );
}

/** The app's own folders, inside the shared ones. */
function appDirsStep({ facts, desired, found, findings }: SetupContext): HostStep {
  const dirs = appDirs(desired.app);
  const params = { app: desired.app };
  const title = `Create ${dirs.app} and ${dirs.data} for "${desired.app}", owned by deploy`;
  const mine = facts.dirs.filter((dir) => dir.path === dirs.app || dir.path === dirs.data);
  const odd = mine.filter((dir) => dir.kind === "link" || dir.kind === "other");
  if (odd.length > 0) {
    found.push(findings.runtimeDirExists(odd.map((dir) => dir.path)));
    return step("app-dirs", title, "blocked", params, "They are not plain directories.");
  }
  const at = (path: string) => mine.find((dir) => dir.path === path);
  if (deployOwned(at(dirs.app)) && deployOwned(at(dirs.data))) {
    return step("app-dirs", title, "in-place", params, "Already there.");
  }
  const kept =
    (at(dirs.data)?.entries ?? 0) > 0
      ? " Its data folder already holds files (kept when the app was removed before); the app uses them again."
      : "";
  return step(
    "app-dirs",
    title,
    "change",
    params,
    `The deploy workflow copies the app's runtime files to ${dirs.app}; its databases keep their data in ${dirs.data}.${kept}`,
  );
}

/**
 * The app's record, which also lists it in the host record. With `second` (a second app on a
 * server OpsCrew created), the record names the first app and the project's repository, written
 * as root through Docker, and there is no host record or "setup finished" flag to write.
 */
function appRecordStep(
  { facts, desired, own, conflict }: SetupContext,
  second?: SecondAppRecord,
): HostStep {
  const access = accessMode(desired);
  const record = appRecord({
    app: desired.app,
    projectId: desired.projectId,
    access,
    hostnames: desired.hostnames,
    services: desired.services,
    memoryMb: desired.memoryMb,
    deployKey: desired.deploy.publicKey,
    home: desired.home,
    second,
    publicPorts: desired.publicPorts,
    mailServer: desired.mailServer,
    releasedByUser: desired.releasedByUser,
    loopbackPorts: desired.linuxGsmPorts?.filter((port) => !desired.publicPorts?.includes(port)),
    web: webOf(desired),
  });
  // A Compose project named like the app may only exist when it is this project's (for example
  // data kept by a teardown); the apply checks again.
  const params = {
    app: record.app,
    projectId: record.projectId,
    access,
    hostnames: record.hostnames.join(" "),
    services: record.services.join(" "),
    memoryMb: record.memoryMb,
    deployKey: record.deployKey,
    ownProject: own !== null,
    ...(desired.home === undefined ? {} : { homeIpv4: desired.home.ipv4 }),
    ...(second === undefined ? {} : { shares: second.shares, repository: second.repository }),
    ...(second?.previousDeployKey === undefined
      ? {}
      : { previousDeployKey: second.previousDeployKey }),
    ...(record.publicPorts === undefined ? {} : { publicPorts: record.publicPorts.join(" ") }),
    ...(record.mailServer === undefined ? {} : { mailServer: record.mailServer }),
    ...(record.releasedByUser === undefined ? {} : { releasedByUser: record.releasedByUser }),
    ...(record.loopbackPorts === undefined
      ? {}
      : { loopbackPorts: record.loopbackPorts.join(" ") }),
    ...(record.web === false ? { web: false } : {}),
  };
  const title = `Record the OpsCrew app "${desired.app}" on this server`;
  if (conflict !== undefined) return step("app-record", title, "blocked", params, conflict);
  const listed =
    second !== undefined || ((facts.record?.apps ?? []).includes(desired.app) && facts.ready);
  if (own !== null && canonicalJson(own) === canonicalJson(record) && listed) {
    return step("app-record", title, "in-place", params, "Already recorded.");
  }
  return step(
    "app-record",
    title,
    "change",
    params,
    second === undefined
      ? `Writes /etc/opscrew/apps/${desired.app}.json with how it is served, its hostnames, folders, Compose project, services and memory limits (the next app's checks read it), lists the app in /etc/opscrew/host.json, and sets /var/lib/opscrew-ready, the flag that says the setup finished.`
      : `Writes /etc/opscrew/apps/${desired.app}.json, as root through Docker (the only change of this plan made as root), with how it is served, its hostnames, folders, Compose project, services, memory limits, deploy key and repository, naming "${second.shares}" as the app whose server this is: the commands of "${second.shares}" and the next app's checks read it.`,
  );
}

/** The `dns-updater` step of the app (see `dnsUpdaterStep`), its finding in `found`. */
function updaterStep({ facts, desired, found }: SetupContext, command: string) {
  const planned = dnsUpdaterStep(facts, desired.app, desired.dnsUpdater, command);
  if (planned?.finding !== undefined) found.push(planned.finding);
  return planned?.step;
}

/** A drill schedule's period in words (`snapshots.drills.schedule`). */
const DRILL_PERIOD = { weekly: "week", daily: "day" } as const;

/**
 * The app's scheduled restore drills (`DesiredHost.drills`, ADR 0034): the `drills` step, whose
 * text names every bound the server's script keeps (research R29) and what anything with root
 * there can do. In place when the facts show the recipe's files, its values (by their SHA-256,
 * only the deploy user's) and the app's one line as planned. Without drills, their removal while
 * the server still has their recipe or line.
 */
function drillsStep({ facts, desired }: SetupContext): HostStep | undefined {
  return drillsFor(facts.drills, desired.app, desired.drills);
}

/**
 * {@link drillsStep} from the drills the server has (`found`), for `app` with `drills` or none.
 * With `login` (a server OpsCrew created, its login the deploy user, with no root), the step runs
 * as the login (`runAs: "login"`), and its removal deletes the copy's data in a container of the
 * pinned `login.image` (the drill's own way), not as root.
 */
function drillsFor(
  facts: HostFacts["drills"],
  app: string,
  drills: DesiredDrills | undefined,
  login?: { image: string },
  removalStorageRoot?: string,
): HostStep | undefined {
  const found = facts.find((item) => item.app === app);
  if (drills === undefined) {
    return found?.recipe === true || (found?.cron.length ?? 0) > 0
      ? drillsRemoval(app, login, removalStorageRoot)
      : undefined;
  }
  const period = DRILL_PERIOD[drills.files.schedule === "daily\n" ? "daily" : "weekly"];
  const storageRoot = drills.storageRoot;
  const params = {
    app,
    ...(login !== undefined ? { runAs: "login" } : {}),
    ...(storageRoot !== undefined ? { storageRoot } : {}),
    valuesSha256: drills.valuesSha256,
    ...Object.fromEntries(
      Object.entries(drills.files).map(([path, text]) => [`${ADDON_FILE_PARAM}${path}`, text]),
    ),
  };
  const title =
    storageRoot !== undefined
      ? `Run a restore drill of "${app}"'s storage server once a ${period}: its latest scheduled snapshot restored into a copy with no internet, checked, then removed`
      : `Run a restore drill of "${app}" once a ${period} on this server: its latest scheduled snapshot restored into a copy with no internet, checked, then removed`;
  const values = found?.values ?? null;
  if (
    found?.recipe === true &&
    sameFiles(found.files, drills.files) &&
    values !== null &&
    values.sha256 === drills.valuesSha256 &&
    values.mode === "600" &&
    sameList(found.cron, [drillCronLine(app)])
  ) {
    return step("drills", title, "in-place", params, "Already set.");
  }
  const dir = appDirs(app).app;
  const project =
    storageRoot !== undefined
      ? { name: `${app}-storage-drill`, data: `${storageRoot}/.drill` }
      : drillProject(app);
  const drillsLogPath =
    storageRoot !== undefined ? `${storageRoot}/.snapshots/drills.log` : `${dir}/${DRILLS_LOG}`;
  const boundsText =
    storageRoot !== undefined
      ? `The deploy user's crontab runs "sh ${dir}/snapshot.sh drill scheduled" at minute ${DRILL_MINUTE} of every hour, ${login === undefined ? "with cron installed first when it is missing" : "all of it as the deploy user, which makes the app's folder when the first deploy has not yet"}; the script drills only in its slot, ${DRILL_SLOT_AFTER_HOURS} hours after the scheduled snapshot's, once a ${period}. The script on the storage server keeps every drill within these bounds: only its own things (the Compose project ${project.name} and ${project.data}), never a container, volume or live file of the app's; only the latest scheduled snapshot, never an older one or the copy off the server; no internet and no published port; it removes what it made, and at its next start what a crashed run left; once a ${period}, never more often than once a day; never beside a deploy, a snapshot or a restore (it takes their lock, and is skipped while it is held); skipped when the storage volume has less free space than the archive's size plus 1 GiB, or the memory is short of the copy's limits; at most ${DRILL_LIMIT_SECONDS / 60} minutes, then its containers are stopped and removed. Each drill writes one line to ${drillsLogPath}, which opscrew status and the scheduled check read. Each drill deletes its copy's data, so this plan is approved with the typed name ${project.name}. Root and the deploy user on the storage server can exceed these bounds. Changing a bound is a new plan and a new approval.`
      : `The deploy user's crontab runs "sh ${dir}/snapshot.sh drill scheduled" at minute ${DRILL_MINUTE} of every hour, ${login === undefined ? "with cron installed first when it is missing" : "all of it as the deploy user, which makes the app's folder when the first deploy has not yet"}; the script drills only in its slot, ${DRILL_SLOT_AFTER_HOURS} hours after the scheduled snapshot's, once a ${period}. The copy's files go to ${dir}/${DRILL_RECIPE}, and the values of .env.preview to its ${DRILL_VALUES}, which only the deploy user can read; the values are supplied at apply time, and this plan holds only their SHA-256. The script on this server keeps every drill within these bounds: only its own things (the Compose project ${project.name}, ${dir}/${DRILL_DIR} and ${project.data}), never a container, volume or file of the app's; only the latest scheduled snapshot, never an older one or the copy off the server; no internet and no published port, and the app's .env never read; it removes what it made, and at its next start what a crashed run left; once a ${period}, never more often than once a day; never beside a deploy, a snapshot or a restore of the app (it takes their lock, and is skipped while it is held); skipped when the disk has less free space than the snapshot's size and 1 GiB and 10% of the disk, or the memory is short of the copy's limits; at most ${DRILL_LIMIT_SECONDS / 60} minutes, then its containers are stopped and removed. Each drill writes one line to ${drillsLogPath}, which opscrew status shows. Each drill deletes its copy's data, so this plan is approved with the typed name ${project.name}. snapshot.sh comes with each deploy of the app, so a change to the repository's deploy can change what a drill does, and anything with root on this server, the docker group included (the deploy user, and the server's own deploy runner, which runs the repository's code), can go beyond these bounds. Changing a bound is a new plan and a new approval.`;
  return step("drills", title, "change", params, boundsText);
}

/**
 * The removal of the app's scheduled restore drills, by a setup plan without them or a teardown:
 * their line, their recipe with its values, and whatever a drill left, a kept copy included.
 */
function drillsRemoval(app: string, login?: { image: string }, storageRoot?: string): HostStep {
  const dir = appDirs(app).app;
  const project =
    storageRoot !== undefined
      ? { name: `${app}-storage-drill`, data: `${storageRoot}/.drill` }
      : drillProject(app);
  return step(
    "drills",
    `Remove the scheduled restore drills of "${app}": their hourly line, their recipe and values, and any copy a drill left`,
    "change",
    {
      app,
      remove: true,
      ...(login === undefined ? {} : { runAs: "login", ...login }),
      ...(storageRoot === undefined ? {} : { storageRoot }),
    },
    `Their line in the deploy user's crontab goes first, so no drill starts, and a drill that is running finishes first; then ${dir}/${DRILL_RECIPE} with its values, ${dir}/${DRILL_DIR}, the containers, networks and volumes of the Compose project ${project.name}, and ${project.data}, a copy kept with --keep included${login === undefined ? "" : `, as the deploy user (${project.data}, whose files belong to the copy's containers, in a container of ${login.image} that Docker runs with no network, as a drill removes it)`}. The app's own containers, data and snapshots stay.`,
  );
}

/** `version` is `pinned` or newer (`2.338.0` style). */
function atLeast(version: string, pinned: string): boolean {
  const [a = [], b = []] = [version, pinned].map((text) => text.split(".").map(Number));
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/** What another platform's runner install does, in a plan's details ({@link runnerInstall}). */
function platformRunnerInstall(app: string, runner: DesiredPlatformRunner, runAs: RunAs): string {
  const { name } = PLATFORM_RUNNER_KINDS[runner.platform];
  const first =
    runAs === "root"
      ? "As root, installs git, curl, xz and the SSH client where they are missing, lets deploy's services run without a login (loginctl enable-linger deploy), and restarts deploy's systemd user manager, and with it deploy's services, if it started before deploy joined the docker group. Then, as deploy, it downloads"
      : "As deploy (the server's first boot lets deploy's services run without a login), it downloads";
  const node =
    runner.node === undefined
      ? ""
      : ` and Node.js ${runner.node.version} (SHA-256 ${runner.node.sha256}), which only the runner's jobs use`;
  return `${first} ${runner.url}, checked against the SHA-256 ${runner.sha256},${node} to ${runnerDir(app)}, registers it on ${name} as ${runner.name} for ${runner.repositoryUrl} alone, with a token ${name} makes while this plan is applied (never part of this plan), and runs it as deploy's systemd user service ${runnerUnit(app)} in the docker group (sg docker). It takes only jobs with the label ${runner.label}, which then run directly on this server, and ${name} never connects to it. The runner does not update itself: a newer OpsCrew installs its newer version.`;
}

/** What another platform's runner removal does, in a plan's details ({@link runnerRemoval}). */
function platformRunnerRemoval(app: string, found: RunnerFact): string {
  return `OpsCrew deletes its registration through ${runnerKind(found)}'s API; then, as deploy, it stops and disables its service ${runnerUnit(app)} and deletes ${runnerDir(app)}.`;
}

/**
 * The step that removes the runner `found` in its folder, GitHub's or another platform's; `why`
 * goes before what it does, `extra` into its parameters.
 */
function runnerRemovalStep(
  found: RunnerFact,
  extra: HostStep["params"],
  why = "",
  scope?: HostStep["scope"],
): HostStep {
  const { app, platform, id } = found;
  if (platform === undefined) {
    return step(
      "github-runner",
      TITLES.removeRunner(app),
      "change",
      { app, remove: true, ...extra },
      `${why}${runnerRemoval(app)}`,
      scope,
    );
  }
  return step(
    "platform-runner",
    `Remove the ${runnerKind(found)} runner of "${app}"`,
    "change",
    { app, remove: true, platform, ...(id === undefined ? {} : { id }), ...extra },
    `${why}${platformRunnerRemoval(app, found)}`,
    scope,
  );
}

/** The Git host was asked, and lists no runner of this name with the id kept on the server. */
function delisted(found: RunnerFact, runner: AnyRunner): boolean {
  if (runner.platform === undefined || runner.listedIds === undefined) return false;
  return found.id === undefined
    ? runner.listedIds.length === 0
    : !runner.listedIds.includes(found.id);
}

/** Why the app's registered runner, as inspection found it, is not the planned one. */
function runnerDifferences(found: RunnerFact, runner: AnyRunner): string[] {
  const why: string[] = [];
  if (runner.platform !== undefined && found.platform !== runner.platform) {
    why.push(`it is ${runnerKind(found)}'s, not ${runnerKind(runner)}'s`);
  }
  if (delisted(found, runner)) why.push(`${runnerKind(runner)} no longer lists it`);
  if (found.version === null || !atLeast(found.version, runner.version)) {
    why.push(`it is at ${found.version ?? "an unknown version"}, older than ${runner.version}`);
  }
  if (found.label !== runner.label) {
    why.push(`it has the label ${found.label ?? "unknown"}, not ${runner.label}`);
  }
  if (found.repositoryUrl !== runner.repositoryUrl) {
    why.push(
      `it is registered with ${found.repositoryUrl ?? "an unknown repository"}, not ${runner.repositoryUrl}`,
    );
  }
  if (!found.active) why.push("its service is not running");
  if (!found.unitCurrent) why.push("its service's unit is not the one OpsCrew writes now");
  return why;
}

/** The runner's step on a server nothing can be planned for. */
function blockedRunnerStep(runner: AnyRunner, reason: string): HostStep {
  const id = runner.platform === undefined ? "github-runner" : "platform-runner";
  return step(id, `Install the ${runnerKind(runner)} runner`, "blocked", {}, reason);
}

/**
 * The app's GitHub Actions runner (`runner: server`): installed when the caller passes one, and
 * removed when it does not and the app has one (its deploy job runs elsewhere now).
 * It is in place once registered with the planned label and repository, at the pinned version or
 * newer (it updates itself), with its service active and its unit OpsCrew's current one. Otherwise it is installed again over its
 * folder, registered again with `--replace`, and its service restarted. `runAs` is how the step
 * runs: as root on a server the user owns, as the login (deploy) on a server OpsCrew created.
 */
function runnerStep(
  facts: Pick<HostFacts, "arch" | "runners">,
  app: string,
  runner: AnyRunner | undefined,
  runAs: RunAs,
): HostStep | undefined {
  const found = runnerOf(facts, app);
  const login: HostStep["params"] = runAs === "login" ? { runAs } : {};
  if (runner === undefined) {
    if (found === undefined) return undefined;
    return runnerRemovalStep(
      found,
      login,
      "The deploy job no longer runs on this server's runner. ",
    );
  }
  const asset = facts.arch === "arm64" ? "linux-arm64" : "linux-x64";
  if (runner.asset !== asset) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The runner's archive is for ${runner.asset}, but this server is ${facts.arch}.`,
      { hint: `Plan again with the runner's ${asset} archive.` },
    );
  }
  if (runner.platform !== undefined) {
    return platformRunnerStep(found, app, runner, runAs);
  }
  const archive = `actions-runner-${runner.asset}-${runner.version}.tar.gz`;
  if (!runner.url.endsWith(`/v${runner.version}/${archive}`)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The runner's archive URL is not the one of version ${runner.version} for ${runner.asset}.`,
      { hint: "Plan again with the pinned runner's URL." },
    );
  }
  const { platform: _, ...pinned } = runner;
  const params = { app, user: "deploy", ...login, ...pinned };
  const title = `Install the GitHub Actions runner ${runner.version} for "${app}", run as deploy, with the label ${runner.label}`;
  const why = found?.registered ? runnerDifferences(found, runner) : [];
  if (found?.registered && why.length === 0) {
    return step(
      "github-runner",
      title,
      "in-place",
      params,
      `Already registered and running (version ${found.version}).`,
    );
  }
  const again =
    why.length === 0
      ? ""
      : `The runner on this server is not the planned one (${listText(why)}), so OpsCrew installs it again over its folder, registers it again in its place and restarts its service. `;
  return step(
    "github-runner",
    title,
    "change",
    params,
    `${again}${runnerInstall(app, runner, runAs)}`,
  );
}

/** {@link runnerStep} for another Git platform's runner (step `platform-runner`). */
function platformRunnerStep(
  found: RunnerFact | undefined,
  app: string,
  runner: DesiredPlatformRunner,
  runAs: RunAs,
): HostStep {
  const { node, listedIds: _, ...pinned } = runner;
  const params: HostStep["params"] = {
    app,
    user: "deploy",
    ...(runAs === "login" ? { runAs } : {}),
    ...pinned,
    ...(node === undefined
      ? {}
      : { nodeVersion: node.version, nodeUrl: node.url, nodeSha256: node.sha256 }),
  };
  const kind = runnerKind(runner);
  const title = `Install the ${kind} runner ${runner.version} for "${app}", run as deploy, with the label ${runner.label}`;
  const why = found?.registered ? runnerDifferences(found, runner) : [];
  if (found?.registered && why.length === 0) {
    const reason = `Already registered and running (version ${found.version}).`;
    return step("platform-runner", title, "in-place", params, reason);
  }
  const again =
    why.length === 0
      ? ""
      : `The runner on this server is not the planned one (${listText(why)}), so OpsCrew installs it again, registers it again in its place and restarts its service. `;
  return step(
    "platform-runner",
    title,
    "change",
    {
      ...params,
      // The registration it replaces, and an install although everything on the server is in place.
      ...(found?.id !== undefined && found.platform === runner.platform ? { id: found.id } : {}),
      ...(found?.registered && delisted(found, runner) ? { rewrite: true } : {}),
    },
    `${again}${platformRunnerInstall(app, runner, runAs)}`,
  );
}

/** OpsCrew made `/srv/runners` on this server: its host record says it was absent before. */
function runnersDirMade(facts: HostFacts): boolean {
  return (["github-runner", "platform-runner"] as const).some(
    (id) => setupEntry(facts, id)?.previous.runners === "absent",
  );
}

/**
 * `item`, a step that installs or removes the runner of `item.params.app`, blocked with the
 * `runner-other-repository` finding when that runner's `.opscrew-runner` names a repository other
 * than `repository` (the project's): another repository's runner is never replaced or removed.
 */
function ownedRunner(
  { facts, found, findings }: MachineContext,
  item: HostStep,
  repository: string,
): HostStep {
  const app = String(item.params.app);
  const there = runnerOf(facts, app);
  const theirs = there?.repositoryUrl ?? null;
  if (there === undefined || theirs === null || sameRepository(theirs, repository)) return item;
  const kind = there.platform === undefined ? undefined : runnerKind(there);
  found.push(findings.runnerOtherRepository(app, theirs, kind));
  return {
    ...item,
    state: "blocked",
    reason: `${runnerDir(app)} holds the runner of another repository.`,
  };
}

/**
 * The runner of `app`, left where it is because the project's repository is unknown (it has no
 * GitHub remote named origin): it may be another repository's. The step changes nothing
 * (`keep`); its reason is the note that says what to do.
 */
function keptRunner(found: RunnerFact, command: string, scope: HostStep["scope"]): HostStep {
  const { app } = found;
  if (found.platform !== undefined) {
    return step(
      "platform-runner",
      `Leave the ${runnerKind(found)} runner of "${app}" on this server`,
      "in-place",
      { app, keep: true },
      `This project has no origin remote OpsCrew can read, so it cannot tell which repository the runner in ${runnerDir(app)} belongs to, and leaves it there. Delete it in the repository's list of runners and delete ${runnerDir(app)}, or add the origin remote and run ${command} again.`,
      scope,
    );
  }
  return step(
    "github-runner",
    `Leave the GitHub Actions runner of "${app}" on this server`,
    "in-place",
    { app, keep: true },
    `This project has no GitHub remote named origin, so OpsCrew cannot tell which repository the runner in ${runnerDir(app)} belongs to, and leaves it there. Remove it under the repository's Settings → Actions → Runners and delete ${runnerDir(app)}, or add the origin remote and run ${command} again.`,
    scope,
  );
}

/**
 * The runner of `app` on a server the user owns or a runner machine ({@link runnerStep}, run as
 * root), never another repository's ({@link ownedRunner}). A removal takes `/srv/runners` too when
 * OpsCrew made it, and an install is blocked while `/srv/runners` is there but not deploy's folder,
 * which OpsCrew never takes over.
 */
function ownRunnerStep(
  ctx: MachineContext,
  app: string,
  runner: AnyRunner | undefined,
  repository: string,
): HostStep | undefined {
  const { facts, found, findings } = ctx;
  const planned = runnerStep(facts, app, runner, "root");
  if (planned === undefined) return undefined;
  const item = ownedRunner(
    ctx,
    planned.params.remove === true
      ? { ...planned, params: { ...planned.params, removeParent: runnersDirMade(facts) } }
      : planned,
    repository,
  );
  if (item.state === "blocked" || item.params.remove === true) return item;
  const dir = facts.dirs.find((entry) => entry.path === RUNNERS_DIR);
  const free =
    dir === undefined || dir.kind === "absent" || (dir.kind === "dir" && dir.owner === "deploy");
  if (item.state !== "change" || free) return item;
  found.push(
    findings.runnersDirTaken(
      dir.kind === "dir" ? dir.owner : undefined,
      runner === undefined ? undefined : runnerKind(runner),
    ),
  );
  return { ...item, state: "blocked", reason: `${RUNNERS_DIR} is not the deploy user's folder.` };
}

/** ` (<image>)` for the image a rendered Compose file names first, for a step title. */
function imageIn(compose: string): string {
  const image = /^\s*image:\s*["']?([^"'\s]+)/m.exec(compose)?.[1];
  return image === undefined ? "" : ` (${image})`;
}

/**
 * The app's own Cloudflare Tunnel connector (`/srv/opscrew/cloudflared/<app>`, Compose project
 * `<app>-tunnel`, with the token of the app's own tunnel) runs whenever the caller passes one:
 * tunnel mode, or a Portainer subdomain in either mode (the tunnel then serves only Portainer's
 * hostname). Without one, the app's connector OpsCrew left behind is removed. Other apps'
 * connectors are never touched.
 */
function tunnelStep({
  facts,
  desired,
  found,
  findings,
  projects,
}: SetupContext): HostStep | undefined {
  const app = desired.app;
  const tunnel = tunnelOf(facts, app);
  const tunnelMode = desired.access === "tunnel";
  if (desired.tunnel === undefined) {
    if (!tunnel.installed) return undefined;
    return step(
      "tunnel-connector",
      TITLES.removeTunnel,
      "change",
      { remove: true, app },
      "No Cloudflare Tunnel is planned any more (the app is served directly and Portainer has no subdomain), so the app's connector is no longer needed.",
    );
  }
  if (tunnelMode) {
    const busy = localPortUsers(facts, TUNNEL_APP_PORT, projects);
    if (busy.length > 0) found.push(findings.tunnelPortInUse(busy));
    // The tunnel reaches SSH at ssh://localhost:<port>: sshd must listen on loopback or everywhere.
    const sshPorts = realSshPorts(facts, desired);
    const sshListeners = facts.listeners.filter(
      (listener) => listener.proto === "tcp" && sshPorts.includes(listener.port),
    );
    const local = (address: string) =>
      isLoopback(address) || ["0.0.0.0", "*", "[::]", "::"].includes(address);
    if (sshListeners.length > 0 && !sshListeners.some((listener) => local(listener.address))) {
      found.push(
        findings.sshdNotLocal(
          sshListeners.map((listener) => `${listener.address}:${listener.port}`),
          pipelineOf(desired.repositoryUrl, REPOSITORY_PIPELINE),
        ),
      );
    }
  }
  const { compose, tunnelId } = desired.tunnel;
  // A different tunnel id means a new tunnel: its token must be written and the connector restarted.
  const sameTunnel = tunnel.tunnelId === tunnelId;
  const params = { app, compose, tunnelId, needsToken: !tunnel.secretFile || !sameTunnel };
  const title = `${TITLES.tunnel} of "${app}"${imageIn(compose)}`;
  if (
    tunnel.installed &&
    tunnel.composeSha256 === sha256Hex(compose) &&
    tunnel.running &&
    tunnel.secretFile &&
    sameTunnel
  ) {
    return step("tunnel-connector", title, "in-place", params, "Already running.");
  }
  if (tunnel.installed && tunnel.tunnelId !== null && !sameTunnel) {
    return step(
      "tunnel-connector",
      title,
      "change",
      params,
      "The tunnel was replaced: OpsCrew writes the new tunnel's token (supplied at apply time, never part of this plan) and restarts the connector.",
    );
  }
  const serves = tunnelMode
    ? `the shared edge answers it on 127.0.0.1:${TUNNEL_APP_PORT}`
    : "it serves only Portainer's subdomain (the app stays served directly)";
  return step(
    "tunnel-connector",
    title,
    "change",
    params,
    `cloudflared runs as the app's own Compose project ${tunnelProject(app)} in ${tunnelDir(app)} and connects out to Cloudflare; no inbound port is opened, and ${serves}. Its token is written to a root-only file at apply time and is never part of this plan.`,
  );
}

function portainerStep({
  facts,
  desired,
  found,
  findings,
  others,
}: SetupContext): HostStep | undefined {
  const portainer = facts.portainer;
  if (desired.portainer === undefined) {
    // Another app on the server may use it.
    if ((!portainer.installed && !portainer.running) || others.length > 0) return undefined;
    return step(
      "portainer",
      TITLES.removePortainer,
      "change",
      { remove: true, deleteData: false, dir: PORTAINER_DIR, runAs: "root" },
      "Portainer is turned off for this project.",
    );
  }
  const { version, compose } = desired.portainer;
  const params = {
    version,
    dir: PORTAINER_DIR,
    runAs: "root",
    composeInitial: compose.initial,
    composeFinal: compose.final,
    needsPassword: !portainer.dataVolume,
  };
  const title = `${TITLES.portainer} ${version} (${PORTAINER_REPOSITORY}), reachable only from the server itself (127.0.0.1:${PORTAINER_PORT})`;
  if (portainer.installed && portainer.running && others.length > 0) {
    return step(
      "portainer",
      title,
      "in-place",
      params,
      `Portainer already runs on this server for ${quoted(others)}; OpsCrew leaves it as it is.`,
    );
  }
  const busy = localPortUsers(facts, PORTAINER_PORT, new Set([PORTAINER_PROJECT]));
  if (busy.length > 0) {
    found.push(findings.portainerPortInUse(busy));
    return step("portainer", title, "blocked", params, `Port ${PORTAINER_PORT} is in use.`);
  }
  // Portainer is opened with `ssh -L 9443:127.0.0.1:9443 deploy@server`: local forwarding.
  const forwarding = facts.sshd?.allowTcpForwarding ?? "yes";
  if (forwarding === "no" || forwarding === "remote") {
    found.push(findings.sshForwardingOff(forwarding));
    return step("portainer", title, "blocked", params, "SSH port forwarding is off.");
  }
  if (
    portainer.installed &&
    portainer.composeSha256 === sha256Hex(compose.final) &&
    portainer.running &&
    !portainer.secretFile
  ) {
    return step("portainer", title, "in-place", params, "Already running.");
  }
  return step(
    "portainer",
    title,
    "change",
    params,
    params.needsPassword
      ? "Portainer runs as its own Compose project in /srv/opscrew/portainer. Its admin password is generated on your computer, written to a root-only file at apply time (never part of this plan) and deleted once the admin account exists."
      : "Portainer runs as its own Compose project in /srv/opscrew/portainer; its existing admin account and data are kept.",
  );
}

/** Steps for a server OpsCrew cannot work on yet: all blocked, the findings say why. */
function allBlocked(desired: DesiredHost): HostStep[] {
  const reason = "OpsCrew cannot prepare this server yet; see the findings.";
  const steps: HostStep[] = [
    step("docker", TITLES.docker, "blocked", {}, reason),
    step("docker-daemon", "Docker daemon settings", "blocked", {}, reason),
    step("deploy-user", TITLES.deployUser, "blocked", {}, reason),
    step("deploy-key", `Authorize the deploy key of "${desired.app}"`, "blocked", {}, reason),
    step("sshd", TITLES.sshd, "blocked", {}, reason),
    ...(desired.mailServer === true ? [] : [step("ufw", TITLES.ufw, "blocked", {}, reason)]),
    ...(desired.sshFrom !== undefined
      ? [step("ssh-firewall", "SSH firewall", "blocked", {}, reason)]
      : []),
    ...(desired.webFilter !== undefined
      ? [step("web-filter", TITLE_WEB_FILTER, "blocked", {}, reason)]
      : []),
    step("fail2ban", "Brute-force protection (fail2ban)", "blocked", {}, reason),
    step("unattended-upgrades", TITLES.upgrades, "blocked", {}, reason),
    ...(sysctlSettings(desired) === ""
      ? []
      : [
          step(
            "sysctl",
            "Raise the kernel settings the app's services need",
            "blocked",
            {},
            reason,
          ),
        ]),
    step("runtime-dirs", TITLES.runtime, "blocked", {}, reason),
    step("app-dirs", `Create the folders of "${desired.app}"`, "blocked", {}, reason),
    step("app-record", `Record the OpsCrew app "${desired.app}"`, "blocked", {}, reason),
    ...(desired.dnsUpdater !== undefined
      ? [
          step(
            "dns-updater",
            `Set up the address updater of "${desired.app}"`,
            "blocked",
            {},
            reason,
          ),
        ]
      : []),
    ...(desired.drills !== undefined
      ? [step("drills", `Schedule the restore drills of "${desired.app}"`, "blocked", {}, reason)]
      : []),
    ...(desired.gameAgent !== undefined
      ? [
          step(
            "game-agent",
            `Install root-owned game-server bounds manifest for "${desired.app}"`,
            "blocked",
            {},
            reason,
          ),
        ]
      : []),
    ...(desired.copyControl !== undefined
      ? [
          step(
            "copy-control",
            `Install copy-control command and forced key for "${desired.app}"`,
            "blocked",
            {},
            reason,
          ),
        ]
      : []),
  ];
  if (desired.runner !== undefined) steps.push(blockedRunnerStep(desired.runner, reason));
  steps.push(...blockedRunnerSopsStep(desired.app, desired.sops, reason));
  if (desired.tunnel !== undefined) {
    steps.push(step("tunnel-connector", TITLES.tunnel, "blocked", {}, reason));
  }
  if (desired.portainer) steps.push(step("portainer", TITLES.portainer, "blocked", {}, reason));
  return steps;
}

/**
 * A Compose project with the app's name that OpsCrew did not deploy, which the app would take over
 * (one another project's app of that name runs is refused as a taken name).
 */
function foreignProject(facts: HostFacts, app: string): boolean {
  return (
    !readableRecords(facts.apps).some((record) => record.app === app) &&
    (facts.containers.some((container) => container.project === app) ||
      facts.volumeProjects.includes(app))
  );
}

/** How the desired app is served: through a tunnel, behind the web filter, or directly. */
function accessMode(desired: DesiredHost): AccessMode {
  if (desired.access === "tunnel") return "tunnel";
  return desired.webFilter !== undefined ? "web-filter" : "public";
}

/**
 * `false` when the desired app serves no web: a server with no web (`web: false`) or a native
 * LinuxGSM game. Its record and claim say so (feature 094); undefined otherwise, as for a mail
 * server, whose own web server holds port 80.
 */
function webOf(desired: DesiredHost): false | undefined {
  if (desired.mailServer === true) return undefined;
  return desired.web === false || desired.linuxGsm === true ? false : undefined;
}

/** The apps with a native LinuxGSM game on the server, from the host inspection. */
function nativeGames(facts: HostFacts): string[] {
  return (facts.linuxGsm ?? []).map((item) => item.app);
}

/**
 * Refusals before any change, each naming the other app: the reserved name, then what
 * {@link claimFindings} finds. Returns why the app cannot be recorded, or undefined.
 */
function conflicts(
  facts: HostFacts,
  desired: DesiredHost,
  findings: HostFindings,
  found: HostFinding[],
): string | undefined {
  const before = found.length;
  if (desired.app === EDGE_PROJECT) found.push(findings.reservedAppName(desired.app));
  // The app's tunnel connector, or the one beside it during a move to another Cloudflare account
  // (`planNextTunnelConnector`), would run as another app's Compose project and take it over.
  if (desired.tunnel !== undefined) {
    const project = tunnelProject(desired.app);
    for (const taken of [project, `${project}-next`]) {
      if (readableRecords(facts.apps).some((r) => r.app === taken)) {
        found.push(findings.tunnelProjectTaken(taken));
      }
    }
  }
  const claim = { ...desired, access: accessMode(desired), web: webOf(desired) };
  found.push(
    ...claimFindings(facts.apps, facts.record?.apps ?? [], claim, findings, nativeGames(facts)),
  );
  return found.length > before ? "See the findings." : undefined;
}

/**
 * The host plan that prepares the server for `desired`. Each step is shared by the apps on the
 * server (Docker, the deploy user, SSH hardening, ufw, the web filter, fail2ban, automatic
 * updates, the shared folders and, when asked for, Portainer) or the app's own (its deploy key,
 * its folders, its record and, when asked for, its GitHub Actions runner and its tunnel
 * connector). While other apps are on the server, a shared part that is there stays as it is: it
 * is planned only when missing. Each step is in place, a change or blocked; every blocked step
 * comes with a finding that says what was found and what to do, and to run `command` (for
 * example `opscrew provision`) again once it is fixed.
 *
 * With `desired.drills`, the app's scheduled restore drills (the `drills` step); a plan in which
 * that step, or its removal, is a change deletes data (`deleteData`): approve it with allowDestroy
 * and the typed name `<app>-drill`. Its values reach the server only at apply
 * (`ApplySecrets.previewValues`).
 *
 * `options.previousDeployKey`: a rotation's old deploy key of the app (`opscrew rotate
 * deploy-key`), which the deploy-key step keeps beside `desired.deploy.publicKey` until the new
 * key proved itself; the next plan without it removes it.
 *
 * With `desired.shares`, the plan of a second app on a server OpsCrew created (see
 * {@link secondAppPlan}); `options.image` is then the pinned image the deploy user removes data in
 * (`IMAGES.busybox.ref`).
 */
export function planHost(
  facts: HostFacts,
  desired: DesiredHost,
  command: string,
  options: { previousDeployKey?: string | undefined; image?: string | undefined } = {},
): HostPlan {
  const f = parseFacts(facts);
  const d = parseInput(
    DesiredHostSchema,
    desired,
    "The settings for this server are not valid",
    "Run opscrew interview again to fix the server settings.",
  );
  const previous = parseInput(
    PublicKeyLineSchema.optional(),
    options.previousDeployKey,
    "The old deploy key is not a valid public key",
    "Put the old key's public half back in its file on this computer, then run the command again.",
  );
  if (d.shares !== undefined) {
    return secondAppPlan(f, d, d.shares.host, command, previous, loginImage(options.image));
  }
  if (f.privilege === "root" || f.privilege === "sudo") {
    if (d.admin.isRoot !== (f.privilege === "root") || d.admin.user !== f.user) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `The server was inspected as ${f.user || "an unknown user"}, but the plan is for ${d.admin.user}.`,
        { hint: "Inspect the server again with the login you want OpsCrew to use." },
      );
    }
  }
  const others = otherActiveApps(f.apps, d.app);
  const setup = (steps: HostStep[], found: HostFinding[]): HostPlan => ({
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: d.app,
    steps,
    findings: found,
    otherApps: assumedApps(others),
    // Scheduled drills delete their copy's data each run, and their removal a kept copy.
    ...(steps.some((item) => item.id === "drills" && item.state === "change")
      ? { deleteData: true }
      : {}),
  });
  const findings = hostFindings(command);
  const fatal = fatalFindings(f, findings);
  if (fatal.length > 0) return setup(allBlocked(d), fatal);
  const found: HostFinding[] = [];
  const conflict = conflicts(f, d, findings, found);
  const own =
    readableRecords(f.apps).find(
      (record) => record.app === d.app && record.projectId === d.projectId,
    ) ?? null;
  const projects = opscrewProjects(f);
  const ctx: SetupContext = {
    facts: f,
    desired: d,
    found,
    findings,
    others,
    own,
    projects,
    conflict,
  };
  const ours = own !== null;
  // A stopped dockerd hides its containers and volumes: never start it from an inspection.
  if (f.docker.kind === "docker-repo" && !f.docker.running && !ours) {
    found.push(findings.dockerStopped());
  }
  if (!f.flock) found.push(findings.noFlock());
  if (foreignProject(f, d.app)) found.push(findings.composeProjectExists(d.app));
  if (d.access === "public" && d.web !== false) {
    const users = webPortUsers(f, projects);
    if (users.length > 0) found.push(findings.portsInUse(users));
  }
  const copyControl = buildCopyControlStep(d.app, d.copyControl, ctx.facts);
  found.push(...copyControl.findings);
  const tuning = tuningStep(f.tuning, d.app, d.tuning);
  found.push(...(tuning?.findings ?? []));
  const steps = [
    packageRepairStep(f),
    dockerStep(
      ctx,
      d.dockerGame === true ? { others: others.map((record) => record.app) } : undefined,
    ),
    dockerDaemonStep(ctx),
    deployUserStep(ctx, d.repositoryUrl),
    deployKeyStep(ctx, [d.deploy.publicKey, ...(previous === undefined ? [] : [previous])]),
    sshdStep(ctx),
    // mailcow manages the firewall's rules itself and refuses to work beside ufw.
    d.mailServer === true ? undefined : ufwStep(ctx),
    serverSshFirewallStep(ctx),
    webFilterStep(ctx),
    fail2banStep(ctx),
    upgradesStep(ctx),
    sysctlStep(ctx),
    ipv6ForwardingStep(ctx),
    tuning?.step,
    runtimeStep(ctx),
    appDirsStep(ctx),
    appRecordStep(ctx),
    updaterStep(ctx, command),
    drillsStep(ctx),
    // Native bounds belong to the subsequent LinuxGSM plan with the service that reads them.
    d.linuxGsm
      ? undefined
      : buildGameAgentStep(d.app, d.gameAgent, ctx.facts.gameAgentBounds?.[d.app]),
    copyControl.step,
    d.crashLoopApart === true ? undefined : crashLoopStep(ctx.facts.crashLoop, d.app, d.crashLoop),
    ...(d.autoscaleApart === true || d.autoscale === undefined
      ? []
      : [
          poolStepOf(ctx.facts.autoscale, d.app, d.autoscale),
          poolRehearsalStep(ctx.facts.autoscale, d.app, d.autoscale),
        ]),
    d.autoscaleApart === true
      ? undefined
      : autoscaleStep(ctx.facts.autoscale, d.app, d.autoscale, d.planCopies),
    ...(d.runner === undefined
      ? d.keepsRunner === true
        ? []
        : [
            runnerSopsStep(f, d.app, d.sops, "root"),
            ownRunnerStep(ctx, d.app, d.runner, d.repositoryUrl),
          ]
      : [
          ownRunnerStep(ctx, d.app, d.runner, d.repositoryUrl),
          runnerSopsStep(f, d.app, d.sops, "root"),
        ]),
    tunnelStep(ctx),
    portainerStep(ctx),
  ].filter((item): item is HostStep => item !== undefined);
  return setup(steps, found);
}

/** The first app as a second app's plan describes it (`DesiredHost.shares.host`). */
type FirstApp = NonNullable<DesiredHost["shares"]>["host"];

/**
 * `image`, the pinned image the deploy user removes data in on a server OpsCrew created (a second
 * app's drills and data), checked.
 */
function loginImage(image: string | undefined): string {
  if (image === undefined || !PINNED_IMAGE_RE.test(image)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "A second app's host plan needs the image the deploy user removes data in, pinned by its digest (name@sha256:...).",
      { hint: "This is a problem in OpsCrew; please report it." },
    );
  }
  return image;
}

/** `item` run as the login (the deploy user) on a server OpsCrew created. */
function runAsLogin(item: HostStep): HostStep {
  return { ...item, params: { ...item.params, runAs: "login" } };
}

/**
 * The deploy keys a second app's record names (its key, and during a rotation the old one): lines
 * holding them are the app's.
 */
function recordedKeys(own: AppRecord | null): string[] {
  if (own?.state !== "active") return [];
  return [own.deployKey, own.previousDeployKey ?? ""].filter((key) => key !== "");
}

/** The key (the base64 word) of an authorized_keys line, as a second app's deploy-key step reads it. */
export function keyBlob(line: string): string {
  return line.trim().split(/\s+/)[1] ?? "";
}

/**
 * The `deploy-key` step of a second app (030, see `appKeyScripts`), as the login: the app's lines
 * are those that hold a key of `drop` (no comment line is). `keys` (none in a teardown) follow
 * every other line of the deploy user's authorized_keys, which stays as inspection read it, in its
 * order, pinned by the SHA-256 of the key lines among them: the first app's (`first`) and other
 * apps' deploy keys and any line OpsCrew did not write. Undefined for a removal with no line of the
 * app's there. `repositoryUrl` (the app's) says what deploys it.
 */
export function secondAppKeyStep(
  facts: HostFacts,
  app: string,
  first: string | undefined,
  keys: readonly string[],
  drop: readonly string[],
  repositoryUrl?: string,
): HostStep | undefined {
  const blobs = new Set(drop.map(keyBlob));
  const found = facts.deployUser?.keys ?? [];
  const own = (line: string) => !line.startsWith("#") && blobs.has(keyBlob(line));
  const mine = found.filter(own);
  const removal = keys.length === 0;
  if (removal && mine.length === 0) return undefined;
  const others = found.filter((line) => !own(line));
  const params = {
    user: "deploy",
    runAs: "login",
    keys: keys.join("\n"),
    drop: [...blobs].join(" "),
    others: sha256Hex(others.map((line) => `${line}\n`).join("")),
  };
  const title = removal
    ? `Remove the deploy key of "${app}" from the deploy user`
    : `Authorize the deploy key of "${app}" for the deploy user`;
  if (mine.length === keys.length && keys.every((key) => mine.includes(key))) {
    return step("deploy-key", title, "in-place", params, "Already authorized.");
  }
  const deployer = pipelineOf(repositoryUrl, ITS_PIPELINE);
  const reason = [
    removal ? "" : `${deployer} deploys "${app}" as the deploy user with this key.`,
    keys.length > 1
      ? "The app's old deploy key stays beside it until a deploy with the new one passed."
      : "",
    `Only the app's own lines change: every other line of the deploy user's authorized_keys stays as it is, in its order, ${first === undefined ? "the deploy key of the app whose server this is" : `the deploy key of "${first}"`} included. If those lines change before this plan is applied, OpsCrew changes nothing.`,
  ];
  return step("deploy-key", title, "change", params, reason.filter(Boolean).join(" "));
}

/**
 * Why a second app's login cannot change the server (030): the server OpsCrew created for `first`
 * has only the deploy login, which becomes root only through Docker. A login that is root, uses
 * sudo or is another user means the facts are of another kind of server; one that cannot run
 * Docker cannot write the app's record.
 */
export function secondAppPrivilege(
  facts: HostFacts,
  findings: HostFindings,
  first: string | undefined,
): HostFinding[] {
  if (facts.privilege === "root" || facts.privilege === "sudo" || facts.user !== "deploy") {
    return [findings.notCreatedServer(facts.user, first)];
  }
  if (facts.privilege !== "docker") return [findings.noDockerRoot(facts.user, first)];
  return [];
}

/** A second app's steps when OpsCrew cannot work on the server: all blocked, the findings say why. */
function secondAppBlocked(desired: DesiredHost): HostStep[] {
  const reason = "OpsCrew cannot prepare this server yet; see the findings.";
  return [
    step("deploy-key", `Authorize the deploy key of "${desired.app}"`, "blocked", {}, reason),
    step("app-dirs", `Create the folders of "${desired.app}"`, "blocked", {}, reason),
    step("app-record", `Record the OpsCrew app "${desired.app}"`, "blocked", {}, reason),
    ...(desired.drills !== undefined
      ? [step("drills", `Schedule the restore drills of "${desired.app}"`, "blocked", {}, reason)]
      : []),
    ...(desired.gameAgent !== undefined
      ? [
          step(
            "game-agent",
            `Install root-owned game-server bounds manifest for "${desired.app}"`,
            "blocked",
            {},
            reason,
          ),
        ]
      : []),
    ...(desired.copyControl !== undefined
      ? [
          step(
            "copy-control",
            `Install copy-control command and forced key for "${desired.app}"`,
            "blocked",
            {},
            reason,
          ),
        ]
      : []),
    ...(desired.runner !== undefined ? [blockedRunnerStep(desired.runner, reason)] : []),
    ...blockedRunnerSopsStep(desired.app, desired.sops, reason),
  ];
}

/**
 * A second app's refusals before any change, each naming the other app: the reserved name, the
 * first app's name, a name OpsCrew reads as a preview (`<other>-pr-<n>`) of the first app or of a
 * recorded app, then what {@link claimFindings} finds
 * over the records and the first app's description as if it were one (its hostnames, its public
 * and LinuxGSM ports, how it is served, whether it serves the web, and an app without a domain),
 * for the app's hostnames and its public and LinuxGSM ports (feature 094).
 * Returns why the app cannot be recorded, or undefined.
 */
function secondAppConflicts(
  facts: HostFacts,
  desired: DesiredHost,
  first: FirstApp,
  findings: HostFindings,
  found: HostFinding[],
): string | undefined {
  const before = found.length;
  if (desired.app === EDGE_PROJECT) found.push(findings.reservedAppName(desired.app));
  if (desired.app === first.app) found.push(findings.firstAppName(first.app));
  const named = [first.app, ...readableRecords(facts.apps).map((record) => record.app)];
  const previewOf = named.find((other) =>
    new RegExp(`^${other}-pr-[1-9][0-9]{0,5}$`).test(desired.app),
  );
  if (previewOf !== undefined) found.push(findings.previewName(desired.app, previewOf));
  // The first app has no record: its plan describes it. The LinuxGSM ports it keeps for itself
  // are apart from its public ones, which decide whether it takes part in the way of serving.
  const publicPorts = first.publicPorts ?? [];
  const firstRecord = appRecord({
    app: first.app,
    projectId: "",
    access: first.access,
    hostnames: first.hostnames,
    services: [],
    memoryMb: first.memoryMb,
    deployKey: "",
    publicPorts,
    loopbackPorts: (first.linuxGsmPorts ?? []).filter((port) => !publicPorts.includes(port)),
    web: first.web,
  });
  const apps =
    desired.app === first.app
      ? facts.apps
      : [...facts.apps, { name: first.app, record: firstRecord }];
  const claim = {
    app: desired.app,
    projectId: desired.projectId,
    access: accessMode(desired),
    hostnames: desired.hostnames,
    publicPorts: desired.publicPorts,
    linuxGsmPorts: desired.linuxGsmPorts,
    web: webOf(desired),
  };
  found.push(...claimFindings(apps, [], claim, findings, nativeGames(facts)));
  return found.length > before ? "See the findings." : undefined;
}

/**
 * The host plan of a second app on a server OpsCrew created for another app, `first` (030, ADR
 * 0035), which holds only the app's own steps:
 * - `deploy-key` as the login, which changes only the app's own lines ({@link secondAppKeyStep});
 * - `app-dirs` as the login (both folders are in the deploy user's shared folders);
 * - `app-record` as root through Docker (the login's `docker` privilege): the record names the
 *   first app and the project's repository, and no host record or "setup finished" flag is
 *   written (the server's first boot set that);
 * - `drills` and `github-runner` as the login, as `planRunner` plans them.
 *
 * The server's setup (Docker, the deploy user, SSH, the firewall, fail2ban, automatic updates, the
 * shared folders, the edge) is the first app's and never planned: a kernel setting the app's
 * services need, or a shared folder that is missing, blocks the plan with a finding. The app's
 * claims are checked over the records found and the first app's description
 * ({@link secondAppConflicts}). The web ports (the shared edge holds them) and Docker's state are
 * not checked. `otherApps` pins the records found, as on a server the user owns.
 */
function secondAppPlan(
  f: HostFacts,
  d: DesiredHost,
  first: FirstApp,
  command: string,
  previous: string | undefined,
  image: string,
): HostPlan {
  const findings = hostFindings(command);
  const others = otherActiveApps(f.apps, d.app);
  const setup = (steps: HostStep[], found: HostFinding[]): HostPlan => ({
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: d.app,
    steps,
    findings: found,
    otherApps: assumedApps(others),
    // Scheduled drills delete their copy's data each run, and their removal a kept copy.
    ...(steps.some((item) => item.id === "drills" && item.state === "change")
      ? { deleteData: true }
      : {}),
  });
  const privilege = secondAppPrivilege(f, findings, first.app);
  const fatal = privilege.length > 0 ? privilege : platformFindings(f, findings);
  if (fatal.length > 0) return setup(secondAppBlocked(d), fatal);
  const found: HostFinding[] = [];
  const conflict = secondAppConflicts(f, d, first, findings, found);
  if (!f.flock) found.push(findings.noFlock());
  if (foreignProject(f, d.app)) found.push(findings.composeProjectExists(d.app));
  const settings = Object.keys(d.sysctl ?? {});
  if (settings.length > 0) found.push(findings.serverSettingNeeded(settings, first.app));
  const missing = SHARED_DIRS.filter(
    (path) => !deployOwned(f.dirs.find((dir) => dir.path === path)),
  );
  if (missing.length > 0) found.push(findings.sharedDirsMissing(missing, first.app));
  const own =
    readableRecords(f.apps).find(
      (record) => record.app === d.app && record.projectId === d.projectId,
    ) ?? null;
  const ctx: SetupContext = {
    facts: f,
    desired: d,
    found,
    findings,
    others,
    own,
    projects: opscrewProjects(f),
    conflict,
  };
  const keys = [d.deploy.publicKey, ...(previous === undefined ? [] : [previous])];
  const recorded = recordedKeys(own);
  const runner = runnerStep(f, d.app, d.runner, "login");
  const tuning = tuningStep(f.tuning, d.app, d.tuning);
  found.push(...(tuning?.findings ?? []));
  const copyControl = buildCopyControlStep(d.app, d.copyControl, f, [first.app]);
  found.push(...copyControl.findings);
  const steps = [
    secondAppKeyStep(f, d.app, first.app, keys, [...keys, ...recorded], d.repositoryUrl),
    runAsLogin(appDirsStep(ctx)),
    appRecordStep(ctx, {
      shares: first.app,
      repository: d.repositoryUrl,
      previousDeployKey: previous,
    }),
    drillsFor(f.drills, d.app, d.drills, { image }),
    copyControl.step,
    // The settings are the server's, but each app asks for them itself, so no other app's plan has
    // to change for this one.
    tuning?.step,
    ...(d.runner === undefined
      ? [
          runnerSopsStep(f, d.app, d.sops, "login"),
          runner === undefined ? undefined : ownedRunner(ctx, runner, d.repositoryUrl),
        ]
      : [
          runner === undefined ? undefined : ownedRunner(ctx, runner, d.repositoryUrl),
          runnerSopsStep(f, d.app, d.sops, "login"),
        ]),
  ].filter((item): item is HostStep => item !== undefined);
  return setup(steps, found);
}

/**
 * The host plan that removes the app `opts.app` from the server, and only its own parts: its
 * GitHub Actions runner (first, so no deploy job runs meanwhile), its containers (by their Compose
 * project label, so they go without a record too), its folder `/srv/apps/<app>`, the line of its
 * scheduled snapshots in the deploy user's crontab (feature 024), its scheduled restore drills
 * (their line, recipe and values) with whatever a drill left, its site and kamal-proxy service
 * on the shared edge, its tunnel connector, its deploy key while other apps stay, and its record.
 * Its data (`/srv/data/<app>`, its Compose volumes, its snapshots in `/srv/apps/<app>/.snapshots`)
 * is deleted only with `deleteData`; otherwise its record stays as `data-kept`, so only its
 * project can take the data again. With the last app the shared edge goes too (the
 * `opscrew-edge` project's containers, network and volumes, and `/srv/edge` when OpsCrew created
 * it), and Portainer (its data only with `deleteData`). The server itself and OpsCrew's host
 * settings stay (`planUndo` reverses those).
 * Nothing is removed when the app's record names another project (`opts.projectId` is this
 * one's), and a runner registered with a repository other than `opts.repositoryUrl` (the
 * project's) blocks the plan rather than going. Without `opts.repositoryUrl` (the project has no
 * GitHub remote) the app's runner stays, named in a step that changes nothing. Findings say to
 * run `command` (for example `opscrew destroy`) again once fixed.
 *
 * With `opts.shares`, the teardown of a second app on a server OpsCrew created (030): the app is
 * never the last one, so the edge, the check keys and Portainer stay with no other record; the
 * deploy-key step removes only the app's own lines (the keys its record names), every other line
 * staying as it is; every step runs as the login, the deploy user, except the record's, which runs
 * as root through Docker, and a record kept with the data still names the first app.
 * `opts.image` is then the pinned image the deploy user removes data in (`IMAGES.busybox.ref`),
 * `opts.deployKey` the app's current deploy key, whose line goes too (a provision that stopped
 * before the record leaves it), and `opts.firstApp` the first app's name: a teardown of that
 * name, or of containers or volumes of the app's name with no record of this project's, has
 * every step blocked, with a finding that names it.
 *
 * A bare-metal LinuxGSM game server's service goes with the app; its user and its files in
 * `/srv/gamesrv/<app>` only with `deleteData`, unless `opts.keepGameFiles` keeps them (a move,
 * which copies only the app's data folders). A second app's game and its agent go as root through
 * the login's Docker access (feature 094). On a server the user owns, the app's own
 * `opscrew-public-port` rules that no other active app's record lists go too (094, Q7), and with the
 * last website OpsCrew's web rules in ufw and its web filter (108, FR-10808).
 */
export function planTeardown(
  facts: HostFacts,
  opts: {
    deleteData: boolean;
    app: string;
    projectId: string;
    repositoryUrl?: string;
    shares?: true;
    image?: string;
    deployKey?: string;
    firstApp?: string;
    keepGameFiles?: true;
    /** The app is a mail server: mailcow stops, and goes with all its mail with `deleteData`. */
    mailServer?: true;
  },
  command: string,
): HostPlan {
  const f = parseFacts(facts);
  if (
    !AppNameSchema.safeParse(opts.app).success ||
    !ProjectIdSchema.safeParse(opts.projectId).success
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The app name must be lower-case letters, digits and dashes, with a project id.",
    );
  }
  const repository = projectRepository(opts);
  const { app, deleteData, projectId } = opts;
  const image = opts.shares === true ? loginImage(opts.image) : undefined;
  const second =
    image === undefined
      ? undefined
      : parseInput(
          z.object({ deployKey: PublicKeyLineSchema, firstApp: AppNameSchema }),
          opts,
          "A second app's teardown needs its current deploy key and the first app's name",
          "This is a problem in OpsCrew; please report it.",
        );
  const login: HostStep["params"] = image === undefined ? {} : { runAs: "login", image };
  const findings = hostFindings(command);
  const listed = f.record?.apps ?? [];
  const own = readableRecords(f.apps).find((record) => record.app === app) ?? null;
  // Without every record OpsCrew cannot tell whether this is the last app.
  const found = [
    ...(image === undefined
      ? privilegeFindings(f, findings)
      : secondAppPrivilege(f, findings, second?.firstApp)),
    ...damagedRecords(f.apps, listed, app, findings),
  ];
  // A second app's teardown never removes another app: the first app, or containers or volumes
  // of the app's name with no record of this project's. Every step is then blocked.
  const isFirst = second !== undefined && app === second.firstApp;
  const foreign = second !== undefined && foreignProject(f, app);
  if (isFirst) found.push(findings.firstAppName(app));
  if (foreign) found.push(findings.composeProjectExists(app));
  const others = otherActiveApps(f.apps, app);
  const plan = (steps: HostStep[]): HostPlan => ({
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "teardown",
    app,
    steps,
    findings: found,
    deleteData,
    otherApps: assumedApps(others),
  });
  if (own !== null && own.projectId !== projectId) {
    found.push(findings.appNameTaken(app, own.projectId, own.state === "data-kept"));
    return plan([]);
  }
  // A second app is never the last: the first app's server keeps what the apps share.
  const last = image === undefined && others.length === 0;
  const dirs = appDirs(app);
  const dir = (path: string) => f.dirs.find((item) => item.path === path);
  const containers = f.containers.filter((container) => container.project === app);
  const volumes = f.volumeProjects.includes(app);
  const dataFiles = (dir(dirs.data)?.entries ?? 0) > 0;
  const steps: HostStep[] = [];

  // The runner goes first, so no deploy job runs while the app is removed.
  const runner = runnerOf(f, app);
  if (runner !== undefined) {
    if (hasRunnerSops(runner.sops) && repository !== undefined) {
      steps.push(
        runnerSopsRemovalStep(
          app,
          image === undefined ? {} : { runAs: "login" },
          "",
          "app",
          runner.sops,
        ),
      );
    }
    steps.push(
      repository === undefined
        ? keptRunner(runner, command, "app")
        : ownedRunner(
            { facts: f, found, findings },
            runnerRemovalStep(
              runner,
              image === undefined ? { removeParent: runnersDirMade(f) } : { runAs: "login" },
            ),
            repository,
          ),
    );
  }

  // A second app's native game goes as root through the login's Docker access, as its install
  // does (feature 094, FR-9418).
  if (own !== null && f.nativeGameAgents?.includes(app)) {
    steps.push(nativeAgentRemovalStep(app));
  }
  // The app's bare-metal LinuxGSM game server, after its agent: its service always, its user and
  // files with its data (a move that copies only the app's data folders keeps them).
  const linuxGsm = linuxGsmTeardownStep(f, app, deleteData && opts.keepGameFiles !== true);
  if (linuxGsm !== undefined) steps.push(linuxGsm);
  if (opts.mailServer === true) steps.push(mailcowRemovalStep(app, deleteData));
  // The scheduled drills go before the app, so none starts while it goes, and so does whatever a
  // drill left: its copy is never the app's data.
  const drill = drillProject(app).name;
  if (
    f.drills.some((item) => item.app === app) ||
    f.containers.some((container) => container.project === drill) ||
    f.volumeProjects.includes(drill)
  ) {
    steps.push(drillsRemoval(app, image === undefined ? undefined : { image }));
  }

  // Data goes only together with the app (its containers or its folder, or files in its data
  // folder), or with its record: never Compose volumes alone, which could be another project's.
  // Its scheduled snapshots' line in the deploy user's crontab goes with it; other apps' stay.
  const scheduled = f.snapshotSchedules.includes(app);
  // Its snapshots (D17) and a game agent's world, backups, config recovery copies and action log
  // are data: they stay in its folder without `deleteData`, as its data does.
  const snapshots = f.snapshotDirs.includes(app) ? snapshotsDir(app) : undefined;
  const kept = [
    ...(snapshots === undefined ? [] : [`its snapshots in ${snapshots}`]),
    ...gameDataOf(f, app),
  ];
  // Each kept part is plural ("its snapshots", "the game's backups") but the game agent's action
  // log: "which stays" when it is all that stays.
  const single =
    kept.length === 1 &&
    f.gameData.some((item) => item.app === app && item.name === "game-agent.audit.jsonl");
  const stay = single ? "stays" : "stay";
  const folder = dir(dirs.app);
  // A folder that holds only that data has no runtime files left.
  const runtime = folder !== undefined && !(kept.length > 0 && folder.entries === kept.length);
  const busy =
    containers.length > 0 ||
    runtime ||
    scheduled ||
    (deleteData && (dataFiles || kept.length > 0 || (own !== null && volumes)));
  const parts = [
    "its containers",
    dirs.app,
    "its site on the shared edge",
    ...(scheduled ? ["its scheduled snapshots in the deploy user's crontab"] : []),
  ];
  const data = listText([`its data in ${dirs.data}`, ...kept, "Compose volumes"]);
  // What is there now, each part only when it is.
  const present = [
    ...(containers.length > 0 ? [`${plural(containers.length, "container")} of the app`] : []),
    ...(runtime ? [`its runtime files in ${dirs.app}`] : []),
    ...(scheduled ? ["its line in the deploy user's crontab (other apps' lines stay)"] : []),
    ...(deleteData && dataFiles ? [`its data in ${dirs.data}`] : []),
    ...(deleteData && own !== null && volumes ? ["its Compose volumes"] : []),
    ...(kept.length === 0 ? [] : [`${listText(kept)}${deleteData ? "" : `, which ${stay}`}`]),
  ];
  steps.push(
    step(
      "app-dirs",
      deleteData
        ? `Remove the app "${app}": ${parts.join(", ")}, and ${data}`
        : `Remove the app "${app}": ${listText(parts)} (${data} stay)`,
      busy ? "change" : "in-place",
      { app, deleteData, ...login },
      busy
        ? `${upperFirst(present.join("; "))}.`
        : kept.length === 0
          ? "Nothing of the app is left."
          : `Only ${listText(kept)} ${single ? "is" : "are"} left, which ${stay}.`,
    ),
  );
  // On a server the user owns, the app's public ports no other active app's record lists close
  // with it (feature 094, Q7); a second app's are its own game's ufw rules (the linuxgsm step).
  const othersPorts = new Set(others.flatMap((other) => other.publicPorts ?? []));
  const closing =
    image === undefined && own?.state === "active"
      ? ownPublicPortRules(f).filter(
          (spec) => own.publicPorts?.includes(spec) === true && !othersPorts.has(spec),
        )
      : [];
  // The last website on a server that keeps other apps (a bot, a game) takes its web rules in ufw
  // and its web filter with it (108, FR-10808): first the ports close, then the filter goes.
  const lastWebsite =
    image === undefined &&
    own?.state === "active" &&
    usesWebPorts(own) &&
    others.length > 0 &&
    !others.some(usesWebPorts);
  // Its rules stay while something that isn't OpsCrew's listens on the web ports.
  const webRulesLeft = lastWebsite ? ownWebRules(f) : [];
  const webUsers = webRulesLeft.length > 0 ? webPortUsers(f, opscrewProjects(f)) : [];
  const webClosing = webUsers.length > 0 ? [] : webRulesLeft;
  if (webUsers.length > 0 && closing.length === 0) {
    const title = `Keep the web ports (${webRulesLeft.join(", ")}) open in ufw. ${webRulesStay(webUsers)}`;
    steps.push(step("ufw", title, "in-place", {}, "Nothing to close.", "app"));
  }
  if (closing.length > 0 || webClosing.length > 0) {
    const what = [
      ...(closing.length > 0
        ? [
            `the public ${closing.length === 1 ? "port" : "ports"} ${closing.join(", ")} of "${app}"`,
          ]
        : []),
      ...(webClosing.length > 0 ? [`the web ports (${webClosing.join(", ")})`] : []),
    ];
    const why = [
      ...(closing.length > 0
        ? [
            `Only the "${UFW_PUBLIC_PORT_COMMENT}" rules for the app's own ports go; a port another app on this server lists stays open.`,
          ]
        : []),
      ...(webClosing.length > 0
        ? [
            `Only OpsCrew's own "${UFW_WEB_COMMENT}" rules for the web ports go: no other app on this server has a website.`,
          ]
        : []),
      ...(webUsers.length > 0 ? [webRulesStay(webUsers)] : []),
    ];
    steps.push(
      step(
        "ufw",
        `Close ${listText(what)} in ufw`,
        "change",
        {
          ...(closing.length > 0 ? { publicPortRemove: closing.join(" ") } : {}),
          ...(webClosing.length > 0 ? { webRemove: webClosing.join(" ") } : {}),
        },
        why.join(" "),
        "app",
      ),
    );
  }
  if (lastWebsite && webFilterPresent(f)) {
    steps.push(
      step(
        "web-filter",
        TITLES.removeWebFilter,
        "change",
        { remove: true },
        `No other app on this server has a website. ${WEB_FILTER_REMOVAL}`,
      ),
    );
  }
  // The app's private network goes once its containers, which listen on it, are gone.
  const networks = Object.entries(f.record?.networks ?? {})
    .filter(([, owner]) => owner === app)
    .map(([iface]) => iface);
  steps.push(...networkRemovals(f, networks, "app"));
  const keys = keyList(others.map((record) => record.deployKey));
  /**
   * A second app's own key lines: removed last, since every step logs in with that key (the
   * removal checks its own result before its login ends).
   */
  let keyRemoval: HostStep | undefined;
  if (second !== undefined) {
    // A second app's own lines only: those holding its current key (a provision that stopped
    // before its record leaves that line) or a key its record names.
    const drop = [second.deployKey, ...recordedKeys(own)];
    keyRemoval = secondAppKeyStep(f, app, second.firstApp, [], drop);
  } else if (!last && f.deployUser !== null && f.deployUser.keys.join("\n") !== keys.join("\n")) {
    steps.push(
      step(
        "deploy-key",
        `Remove the deploy key of "${app}" from the deploy user`,
        "change",
        { user: "deploy", keys: keys.join("\n") },
        `The deploy keys of ${quoted(others)} stay.`,
      ),
    );
  }
  if (tunnelOf(f, app).installed) {
    steps.push(
      step(
        "tunnel-connector",
        `${TITLES.removeTunnel} of "${app}" and its token file`,
        "change",
        { remove: true, app },
        `Its Compose project ${tunnelProject(app)} and ${tunnelDir(app)}; other apps' connectors stay.`,
      ),
    );
  }
  // The app's address updater, and its script and units with the last instance.
  const updater = dnsUpdaterTeardownStep(f, app);
  if (updater !== undefined) steps.push(updater);
  // The app's copy-control key, and its shared script when no other copy-control key remains.
  const copyCtrl = copyControlInstalledFor(f, app);
  if (copyCtrl.hasKeyForApp || (last && copyCtrl.hasScript)) {
    steps.push(
      step("copy-control", `Remove copy-control command and key for "${app}"`, "change", {
        app,
        remove: true,
        removeScript: !copyCtrl.hasOtherAppKey,
      }),
    );
  }
  // The app's uptime reports, and their script and units with the last one.
  const report = uptimeReportTeardownStep(f, app);
  if (report !== undefined) steps.push(report);
  // The app's crash-loop controller, keeping actions.log.
  const crashLoop = crashLoopTeardownStep(f, app);
  if (crashLoop !== undefined) steps.push(crashLoop);
  // What the app asked of the whole server, as far as no other app asks for it.
  const tuning = tuningTeardownStep(f.tuning, app);
  if (tuning !== undefined) steps.push(tuning);
  // The app's bounded autoscaling controller, keeping actions.log.
  const autoscale = autoscaleTeardownStep(f, app);
  if (autoscale !== undefined) steps.push(autoscale);
  // The add-ons the app turned on (or left without a record, with the last app); Beszel's
  // history and the monitoring stack's volumes only with the app's data.
  for (const kind of ADDON_KINDS) {
    const fact = f.addons[kind];
    if (kind === "alloy") {
      const owners = alloyOwners(f.record?.addons);
      const sharedApps = Object.keys(f.alloy?.apps ?? {});
      const present =
        fact.installed ||
        f.containers.some((container) => container.project === ADDON_PROJECTS.alloy) ||
        fact.dataVolume ||
        fact.secretFile;
      if (f.alloy?.shared === true) {
        const hasApp = owners.includes(app) || sharedApps.includes(app);
        const others = [...new Set([...owners, ...sharedApps])].filter((o) => o !== app);
        if (present && (hasApp || (owners.length === 0 && sharedApps.length === 0 && last))) {
          steps.push(sharedAlloyRemoval(app, "root", others.length > 0));
        }
      } else {
        const owner = owners[0];
        if (present && (owner === app || (owner === undefined && last))) {
          steps.push(addonRemoval("alloy", app, "root", false));
        }
      }
      continue;
    }
    const owner = f.record?.addons?.[kind];
    const keepData = kind === "beszel" && !deleteData;
    const present =
      fact.installed ||
      f.containers.some((container) => container.project === ADDON_PROJECTS[kind]) ||
      (kind === "monitoring"
        ? deleteData && fact.dataVolume
        : fact.dataVolume || (!keepData && fact.secretFile));
    if (present && (owner === app || (owner === undefined && last))) {
      steps.push(
        kind === "monitoring"
          ? monitoringRemoval("root", deleteData)
          : addonRemoval(kind, app, "root", keepData),
      );
    }
  }
  // The project's check key goes with the last app; another repository's stays.
  const checked = f.deployUser?.checkKeys?.find(
    (name) => repository !== undefined && sameRepository(`https://github.com/${name}`, repository),
  );
  if (last && checked !== undefined) steps.push(checkKeyRemoval("root", checked));
  if (last) {
    // The folder goes only when OpsCrew created it; a /srv/edge of the user's own stays.
    const removeDir =
      setupEntry(f, "runtime-dirs")?.previous.edge === "absent" && dir(EDGE_DIR)?.kind !== "absent";
    const edge =
      removeDir ||
      f.containers.some((container) => container.project === EDGE_PROJECT) ||
      f.volumeProjects.includes(EDGE_PROJECT);
    if (edge) {
      steps.push(
        step(
          "edge",
          removeDir
            ? `Remove the shared edge in ${EDGE_DIR} (Caddy and kamal-proxy): its containers, network and volumes, and the folder`
            : `Remove the shared edge (Caddy and kamal-proxy, Compose project ${EDGE_PROJECT}): its containers, network and volumes`,
          "change",
          { removeDir },
          removeDir
            ? "No other OpsCrew app is left on this server."
            : `No other OpsCrew app is left on this server. ${EDGE_DIR} stays: it was there before OpsCrew.`,
        ),
      );
    }
    if (f.portainer.installed || (deleteData && f.portainer.dataVolume)) {
      steps.push(
        step(
          "portainer",
          deleteData ? TITLES.removePortainerData : TITLES.removePortainer,
          "change",
          { remove: true, deleteData },
        ),
      );
    }
  }
  const isListed = listed.includes(app);
  const keepData = !deleteData && own !== null && (dataFiles || volumes || kept.length > 0);
  if (keepData) {
    // A second app's kept record still names the first app, whose commands then still see it.
    const second =
      image !== undefined && own?.shares !== undefined && own.repository !== undefined
        ? { shares: own.shares.app, repository: own.repository }
        : undefined;
    const record = dataKeptRecord(app, projectId, second);
    steps.push(
      step(
        "app-record",
        `Record that only the data of "${app}" stays on this server`,
        canonicalJson(own) === canonicalJson(record) && !isListed ? "in-place" : "change",
        { app, keepData: true, projectId, ...second },
        "Its hostnames are free for other apps; its name stays with its project, which can take the data again.",
      ),
    );
  } else if (own !== null || isListed) {
    steps.push(
      step("app-record", `Remove the record of "${app}" from this server`, "change", {
        app,
        keepData: false,
        projectId,
      }),
    );
  }
  if (keyRemoval !== undefined) steps.push(keyRemoval);
  if (isFirst || foreign) {
    return plan(steps.map((item) => ({ ...item, state: "blocked", reason: "See the findings." })));
  }
  return plan(steps);
}

/** Rules OpsCrew added (by comment) that were not there before it, as `port/proto`. */
function rulesToRemove(
  facts: HostFacts,
  previous: HostRecordEntry["previous"] | undefined,
): string[] {
  const before = new Set(
    String(previous?.rules ?? "")
      .split(",")
      .map((rule) => rule.trim())
      .filter((rule) => rule !== ""),
  );
  return facts.firewall.ufwRules
    .filter(
      (rule) =>
        rule.comment === UFW_SSH_COMMENT ||
        rule.comment === UFW_WEB_COMMENT ||
        rule.comment === UFW_PUBLIC_PORT_COMMENT,
    )
    .filter((rule) => !before.has(rule.rule))
    .map((rule) => /^allow (\d{1,5}\/(?:tcp|udp))$/.exec(rule.rule)?.[1])
    .filter((rule): rule is string => rule !== undefined);
}

/**
 * The host plan that reverses OpsCrew's own host changes, from the record in
 * `/etc/opscrew/host.json`: Portainer, the tunnel connectors and runners left behind, the shared
 * folders when empty, automatic updates, firewall rules, SSH settings and the deploy user, then
 * OpsCrew's records.
 * Refused while an app is still set up on the server (an app removed with its data kept is not:
 * its data folder stays), and while a runner registered with a repository other than
 * `opts.repositoryUrl` (the project's) is there: it is another project's, and it runs as the deploy
 * user. Without `opts.repositoryUrl` (the project has no GitHub remote) no runner is removed: each
 * is named in a step that changes nothing, and the deploy user and OpsCrew's records stay while any
 * is there, so that an undo with the repository can finish. Anything
 * OpsCrew did not install is left alone, and Docker stays installed (other software may use it).
 * A runner machine is taken back with this plan too. Findings say to run `command` (for example
 * `opscrew destroy --undo-host`) again once fixed.
 */
export function planUndo(
  facts: HostFacts,
  opts: {
    repositoryUrl?: string;
    storage?: { app: string; dir: string; deleteData?: boolean };
  },
  command: string,
): HostPlan {
  const f = parseFacts(facts);
  const repository = projectRepository(opts);
  const findings = hostFindings(command);
  const listed = f.record?.apps ?? [];
  const found = [
    ...privilegeFindings(f, findings),
    ...damagedRecords(f.apps, listed, "", findings),
  ];
  if (f.recordDamaged) found.push(findings.recordDamaged());
  const others = otherActiveApps(f.apps, "");
  const active = others.map((record) => record.app);
  if (active.length > 0) found.push(findings.appStillDeployed(active));
  if (!f.flock) found.push(findings.noFlock());
  const record = f.record;
  const steps: HostStep[] = [];
  const app = "";
  if (record === null) {
    if (opts.storage !== undefined) {
      const storageApp = opts.storage.app;
      const storageDir = opts.storage.dir;
      const deleteData = opts.storage.deleteData === true;
      steps.push(
        step(
          "storage",
          deleteData
            ? `Remove the storage edge, SFTP user and group, sshd drop-in, and stored files under ${storageDir}/${storageApp}`
            : `Remove the storage edge, SFTP user and group, and sshd drop-in (files in ${storageDir} stay)`,
          "change",
          { remove: true, app: storageApp, dir: storageDir, deleteData },
        ),
      );
    }
    return {
      schemaVersion: HOST_PLAN_SCHEMA_VERSION,
      purpose: "undo",
      app,
      steps,
      findings: found,
      ...(opts.storage?.deleteData === true ? { deleteData: true } : {}),
    };
  }
  const entry = (id: HostStepId) => setupEntry(f, id);
  const repair = packageRepairStep(f);
  if (repair) steps.push(repair);

  const storageEntry = entry("storage");
  if (storageEntry || opts.storage !== undefined) {
    const storageApp = opts.storage?.app ?? String(storageEntry?.previous.app ?? "");
    const storageDir = opts.storage?.dir ?? String(storageEntry?.previous.dir ?? "/srv/storage");
    const deleteData = opts.storage?.deleteData === true;
    steps.push(
      step(
        "storage",
        deleteData
          ? `Remove the storage edge, SFTP user and group, sshd drop-in, and stored files under ${storageDir}/${storageApp}`
          : `Remove the storage edge, SFTP user and group, and sshd drop-in (files in ${storageDir} stay)`,
        "change",
        { remove: true, app: storageApp, dir: storageDir, deleteData },
      ),
    );
  }
  if (entry("portainer") && (f.portainer.installed || f.portainer.running)) {
    steps.push(
      step(
        "portainer",
        "Remove Portainer (its data volume stays; delete it with opscrew portainer disable)",
        "change",
        { remove: true, deleteData: false },
      ),
    );
  }
  // Each app's teardown removes its connector; one left behind goes here.
  if (entry("tunnel-connector")) {
    for (const tunnel of f.tunnels) {
      steps.push(
        step(
          "tunnel-connector",
          `${TITLES.removeTunnel} of "${tunnel.app}"`,
          "change",
          { remove: true, app: tunnel.app },
          undefined,
          "shared",
        ),
      );
    }
  }
  // Each app's teardown removes its runner; one left behind goes here. Another repository's
  // runner blocks the undo, whether OpsCrew's record lists the runners or not; with the
  // repository unknown, each runner stays and is named.
  const runners = f.runners.flatMap((runner) => {
    const remove =
      repository === undefined
        ? keptRunner(runner, command, "shared")
        : ownedRunner(
            { facts: f, found, findings },
            runnerRemovalStep(runner, { removeParent: runnersDirMade(f) }, "", "shared"),
            repository,
          );
    return repository !== undefined && hasRunnerSops(runner.sops)
      ? [runnerSopsRemovalStep(runner.app, {}, "", "shared", runner.sops), remove]
      : [remove];
  });
  if (repository === undefined || entry("github-runner") || entry("platform-runner")) {
    steps.push(...runners);
  }
  const runtime = entry("runtime-dirs");
  if (runtime) {
    const created: string[] = SHARED_DIRS.filter(
      (path) => runtime.previous[path.slice("/srv/".length)] === "absent",
    );
    const existing = f.dirs.filter((dir) => created.includes(dir.path) && dir.kind === "dir");
    const kept = existing.filter((dir) => (dir.entries ?? 0) > 0).map((dir) => dir.path);
    if (created.length > 0 && existing.length > 0) {
      steps.push(
        step(
          "runtime-dirs",
          `Remove ${listText(created)} if they are empty`,
          existing.some((dir) => (dir.entries ?? 0) === 0) ? "change" : "in-place",
          { dirs: created.join(" ") },
          kept.length > 0
            ? `${listText(kept)} still ${kept.length === 1 ? "holds" : "hold"} files (for example app data you kept), so ${kept.length === 1 ? "it stays" : "they stay"}.`
            : undefined,
        ),
      );
    }
  }
  const upgrades = entry("unattended-upgrades");
  if (upgrades) {
    const removePackage = upgrades.previous.installed === false;
    const disableService = !removePackage && upgrades.previous.serviceEnabled === false;
    steps.push(
      step(
        "unattended-upgrades",
        removePackage
          ? "Remove OpsCrew's automatic-update settings and the unattended-upgrades package it installed"
          : "Remove OpsCrew's automatic-update settings",
        "change",
        { removePackage, disableService },
      ),
    );
  }
  const sysctl = entry("sysctl");
  if (sysctl) {
    // The values the kernel used before OpsCrew raised them, as the setup recorded them.
    const restore = String(sysctl.previous.values ?? "");
    steps.push(
      step(
        "sysctl",
        `Remove OpsCrew's kernel settings (${SYSCTL_FILE})${restore === "" ? "" : ` and put back ${listText(restore.split(" ").map((s) => s.replace("=", " = ")))}`}`,
        "change",
        { restore },
      ),
    );
  }
  if (entry("ipv6-forwarding")) {
    steps.push(
      step(
        "ipv6-forwarding",
        "Take back what lets Docker turn on IPv6 forwarding",
        f.ipv6.approved ? "change" : "in-place",
        {},
        `Removes ${IPV6_APPROVED_FILE}. Forwarding goes off when the server restarts, unless something else needs it.`,
      ),
    );
  }
  // Each app's teardown takes its tuning back; what is left goes here.
  const tuning = tuningUndoStep(f.tuning);
  if (tuning !== undefined) {
    steps.push(tuning.step);
    found.push(...tuning.findings);
  }
  const fail2ban = entry("fail2ban");
  if (fail2ban) {
    const removePackage = fail2ban.previous.installed === false && f.packages.fail2ban;
    const disableService = !removePackage && fail2ban.previous.active === false;
    steps.push(
      step(
        "fail2ban",
        removePackage
          ? "Remove OpsCrew's fail2ban jail and the fail2ban package it installed"
          : "Remove OpsCrew's fail2ban jail for SSH",
        f.fail2ban.jail !== null || removePackage || (disableService && f.fail2ban.active)
          ? "change"
          : "in-place",
        { removePackage, disableService },
      ),
    );
  }
  // Each app's teardown removes its private network; one left behind goes here.
  steps.push(...networkRemovals(f, Object.keys(record.networks ?? {}), "shared"));
  if (entry("web-filter") && webFilterPresent(f)) {
    steps.push(
      step("web-filter", TITLES.removeWebFilter, "change", { remove: true }, WEB_FILTER_REMOVAL),
    );
  }
  if (sshFirewallPresent(f)) steps.push(sshFirewallRemoval());
  // Each app's teardown removes its address updater; what is left goes here.
  const updater = dnsUpdaterUndoStep(f);
  if (updater !== undefined) steps.push(updater);
  // Each app's teardown removes its uptime reports; what is left goes here.
  const report = uptimeReportUndoStep(f);
  if (report !== undefined) steps.push(report);
  // Each app's teardown removes its crash-loop controller; what is left goes here.
  const crashLoop = crashLoopUndoStep(f);
  if (crashLoop !== undefined) steps.push(crashLoop);
  // Each app's teardown removes its autoscaling controller; what is left goes here.
  const autoscale = autoscaleUndoStep(f);
  if (autoscale !== undefined) steps.push(autoscale);
  // An app's servers on demand go before its teardown; what no app uses any more goes here.
  const pool = poolUndoStep(f.autoscale);
  if (pool !== undefined) steps.push(pool);
  // Each app's teardown removes its LinuxGSM service; one an older teardown left goes here.
  steps.push(...linuxGsmUndoSteps(f));
  const ufw = entry("ufw");
  if (ufw) {
    const removeRules = rulesToRemove(f, ufw.previous);
    const disable = ufw.previous.active === false && f.firewall.ufw === "active";
    const removePackage = ufw.previous.installed === false && f.packages.ufw;
    // OpsCrew set the default policies when it turned ufw on, and the default incoming policy
    // when ufw was on but allowed everything in; put the old ones back.
    const policy = (key: string) => {
      const value = ufw.previous[key];
      const changed =
        ufw.previous.active === false || (key === "defaultIncoming" && value === "allow");
      return changed && typeof value === "string" && /^(allow|deny|reject)$/.test(value)
        ? value
        : "";
    };
    const defaults = {
      defaultIncoming: policy("defaultIncoming"),
      defaultOutgoing: policy("defaultOutgoing"),
      defaultRouted: policy("defaultRouted"),
    };
    const current = f.firewall.ufwDefaults;
    const defaultsDiffer =
      current !== null &&
      ((defaults.defaultIncoming !== "" && defaults.defaultIncoming !== current.incoming) ||
        (defaults.defaultOutgoing !== "" && defaults.defaultOutgoing !== current.outgoing) ||
        (defaults.defaultRouted !== "" && defaults.defaultRouted !== current.routed));
    const nothing = removeRules.length === 0 && !disable && !removePackage && !defaultsDiffer;
    steps.push(
      step(
        "ufw",
        disable
          ? "Turn the ufw firewall off again, remove OpsCrew's rules and put the previous default policies back"
          : defaults.defaultIncoming === "allow"
            ? 'Remove the firewall rules OpsCrew added and put the previous default policy for incoming traffic ("allow") back'
            : "Remove the firewall rules OpsCrew added",
        nothing ? "in-place" : "change",
        { removeRules: removeRules.join(" "), disable, removePackage, ...defaults },
        removeRules.length > 0 ? `Rules: ${removeRules.join(", ")}.` : undefined,
      ),
    );
  }
  if (entry("sshd")) steps.push(sshdRemoval(f, {}));
  const deploy = entry("deploy-user");
  // The runners left above run as deploy: it stays while any is there.
  const kept = repository === undefined ? f.runners.map((runner) => `"${runner.app}"`) : [];
  if (deploy && deploy.previous.existed === false) {
    steps.push(
      kept.length > 0
        ? step(
            "deploy-user",
            `Keep the deploy user OpsCrew created: the ${f.runners.every((runner) => runner.platform === undefined) ? "GitHub Actions runners" : "runners"} left on this server run as it`,
            "in-place",
            { keep: true },
            `The ${kept.length === 1 ? "runner" : "runners"} of ${listText(kept)} ${kept.length === 1 ? "runs" : "run"} as deploy, so the user stays while ${kept.length === 1 ? "it is" : "they are"} there.`,
          )
        : step(
            "deploy-user",
            "Remove the deploy user OpsCrew created (and its home directory)",
            f.deployUser === null ? "in-place" : "change",
            {},
          ),
    );
  }
  const daemon = entry("docker-daemon");
  if (daemon && daemon.previous.file === "absent") {
    const title = "Remove the /etc/docker/daemon.json OpsCrew wrote";
    if (f.dockerDaemonJson === "opscrew") {
      steps.push(
        step(
          "docker-daemon",
          title,
          "change",
          {},
          "Docker reloads its settings; running containers keep running.",
        ),
      );
    } else if (f.dockerDaemonJson === "other") {
      steps.push(
        step(
          "docker-daemon",
          title,
          "in-place",
          {},
          "The file was changed after OpsCrew wrote it, so OpsCrew leaves it alone.",
        ),
      );
    }
  }
  if (entry("docker")) {
    steps.push(
      step(
        "docker",
        "Leave Docker installed",
        "in-place",
        {},
        "OpsCrew does not remove Docker, because other software on the server may use it. Remove it yourself with apt if you no longer need it.",
      ),
    );
  }
  // What it keeps needs OpsCrew's records, so that a later undo can finish the job.
  steps.push(
    kept.length > 0
      ? step(
          "app-record",
          "Keep OpsCrew's records of its changes (/etc/opscrew) while a runner is left",
          "in-place",
          { keep: true },
          `OpsCrew's records stay on the server until the ${kept.length === 1 ? "runner is" : "runners are"} gone; add the origin remote and run ${command} again to finish.`,
          "shared",
        )
      : step(
          "app-record",
          "Remove OpsCrew's records of the apps and of its changes (/etc/opscrew)",
          "change",
          {},
          undefined,
          "shared",
        ),
  );
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "undo",
    app,
    steps,
    findings: found,
    otherApps: assumedApps(others),
    ...(opts.storage?.deleteData === true ? { deleteData: true } : {}),
  };
}

/**
 * Steps that remove the private networks of the interfaces `ifaces` (named in the host record):
 * OpsCrew's ufw rules for admin pages on it when there are any (120), each interface's filter, then
 * the interface, leaving Docker's drop-in for the recorded
 * interfaces that stay.
 */
function networkRemovals(
  facts: HostFacts,
  ifaces: readonly string[],
  scope: HostStep["scope"],
): HostStep[] {
  const staying = Object.keys(facts.record?.networks ?? {})
    .filter((iface) => !ifaces.includes(iface))
    .sort();
  return [...ifaces].sort().flatMap((iface) => {
    const pages = adminPortRulesOn(facts, iface);
    return [
      ...(pages.length === 0
        ? []
        : [
            step(
              "admin-ports",
              `Close the game's admin pages to every device on ${iface}`,
              "change",
              { interface: iface, remove: true },
              `OpsCrew's own ufw rules go (${pages.map((rule) => `ufw allow ${rule}`).join("; ")}). Your own rules stay.`,
              scope,
            ),
          ]),
      ...interfaceRemoval(iface, staying, scope),
    ];
  });
}

/**
 * The steps that remove the private network of the interface `iface`: its filter, then the
 * interface, Docker's drop-in keeping the interfaces `staying`.
 */
function interfaceRemoval(
  iface: string,
  staying: readonly string[],
  scope: HostStep["scope"],
): [HostStep, HostStep] {
  return [
    step(
      "network-filter",
      `Remove the private network's filter on ${iface}`,
      "change",
      { interface: iface, remove: true },
      `Docker stops requiring ${networkFilterService(iface)}, then OpsCrew's chain ${networkFilterChain(iface)}, its jump from DOCKER-USER, the unit and ${networkFilterScriptPath(iface)} are removed. Your own rules stay.`,
      scope,
    ),
    step(
      "network",
      `Remove the private network's WireGuard interface ${iface}: its configuration, key and firewall rules`,
      "change",
      { interface: iface, remove: true, otherInterfaces: staying.join(" ") },
      `${networkUnit(iface)} is stopped and disabled, and ${networkConfigPath(iface)}, ${networkKeyPath(iface)} and OpsCrew's ufw rules for it ("${UFW_NETWORK_COMMENT}", "${UFW_NETWORK_SSH_COMMENT}", "${UFW_NETWORK_LOCAL_COMMENT}") are removed. ${staying.length > 0 ? `Docker keeps starting after ${listText(staying)}.` : "Docker's drop-in for OpsCrew's interfaces goes too."}`,
      scope,
    ),
  ];
}

/**
 * The network's state as inspection read it as root (`HostFacts.network`, with ufw's rules in
 * `firewall.ufwRules`) is the plan's, as the step's check on the server compares them: false when
 * it was not read.
 */
function networkInPlace(facts: HostFacts, p: NetworkStepParams): boolean {
  const network = facts.network;
  const found = network?.interfaces.find((item) => item.name === p.interface);
  if (network === null || found === undefined) return false;
  const rules = facts.firewall.ufwRules;
  const ip = hostAddress(p.address);
  // The Docker networks' rules to this address: exactly the planned ports.
  const localPorts = rules.flatMap((item) => {
    const port = new RegExp(
      `^allow from \\S+ to ${ip.replaceAll(".", "\\.")} port (\\d+) proto tcp$`,
    ).exec(item.rule)?.[1];
    return item.comment === UFW_NETWORK_LOCAL_COMMENT && port !== undefined ? [Number(port)] : [];
  });
  const hashes = networkFileHashes(p);
  return (
    found.config === hashes.config &&
    found.publicKey === p.publicKey &&
    found.enabled &&
    found.active &&
    network.dropIn === hashes.dropIn &&
    networkUfwRules(p).every(({ rule }) => rules.some((item) => item.rule === rule)) &&
    localPorts.every((port) => p.localPorts.includes(port)) &&
    found.addresses.includes(p.address) &&
    sameList(
      found.peers,
      p.peers.map((peer) => peer.publicKey),
    ) &&
    sameList(
      found.presharedPeers ?? [],
      p.peers.filter((peer) => peer.presharedKey === true).map((peer) => peer.publicKey),
    )
  );
}

/**
 * The network's filter as inspection read it as root (`HostFacts.network.filters`) is the plan's,
 * as the step's check on the server compares them: false when it was not read.
 */
function networkFilterInPlace(facts: HostFacts, p: NetworkFilterParams): boolean {
  const network = facts.network;
  const found = network?.filters.find((item) => item.name === p.interface);
  if (network === null || found === undefined) return false;
  const hashes = networkFilterFileHashes(p);
  return (
    found.script === hashes.script &&
    found.dropIn === hashes.dropIn &&
    network.filterUnit === hashes.unit &&
    found.enabled &&
    found.active &&
    found.jump &&
    networkFilterFields({ ...p, rules: found.rules }).rules === networkFilterFields(p).rules
  );
}

/** Throws INVALID_INPUT unless `app` is an OpsCrew app name. */
function requireAppName(app: string): void {
  if (!AppNameSchema.safeParse(app).success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The app name must be lower-case letters, digits and dashes.",
    );
  }
}

/**
 * The opening of the private network's plans (`planNetwork`, `planPublicSsh`, `planGrant`) for
 * `app`: the facts, checked, the findings that name `command`, and those that block the plan
 * already. The facts these plans need are read without root, or as root the way the apply becomes
 * root, so root through Docker is enough.
 */
function networkPlanStart(
  facts: HostFacts,
  app: string,
  command: string,
): { f: HostFacts; findings: HostFindings; found: HostFinding[] } {
  const f = parseFacts(facts);
  requireAppName(app);
  const findings = hostFindings(command);
  const found = f.privilege === "docker" ? [] : privilegeFindings(f, findings);
  return { f, findings, found };
}

/**
 * The setup plan of the private network's `steps` for `app`, blocked by `found`. Each step's
 * scripts are made now, so bad parameters fail before anything is approved.
 */
function networkPlan(app: string, steps: HostStep[], found: HostFinding[]): HostPlan {
  const plan: HostPlan = {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    steps,
    findings: found,
  };
  for (const planned of steps) stepScripts(plan, planned);
  return plan;
}

/**
 * The step `id` of a plan of the private network: blocked by `blocker`, in place, or a change for
 * `reason`.
 */
function networkStep(
  id: HostStepId,
  title: string,
  params: HostStep["params"],
  blocker: HostFinding | undefined,
  inPlace: boolean,
  reason: string,
): HostStep {
  if (blocker !== undefined) return step(id, title, "blocked", params, blocker.message);
  if (inPlace) return step(id, title, "in-place", params, "Already set.");
  return step(id, title, "change", params, reason);
}

/** The `network-filter` step of `planNetwork`: per-port rules, then the default deny. */
function networkFilterStep(
  facts: HostFacts,
  p: NetworkFilterParams,
  blocker: HostFinding | undefined,
): HostStep {
  const rules = sortedRules(p.rules);
  const ports = rules.map((rule) => String(rule.port));
  // An admin page's port (120) is named with its page and devices, apart from the services'.
  const services = rules.flatMap((rule) => (rule.page === undefined ? [String(rule.port)] : []));
  const pages = pagesOpened(rules, p.address);
  const title =
    ports.length === 0
      ? `Drop every new connection to ${p.address} on the private network: nothing is published there`
      : [
          ...(services.length === 0
            ? []
            : [
                `Let only the app's servers and the devices granted access reach TCP ${services.length === 1 ? "port" : "ports"} ${listText(services)} on ${p.address}`,
              ]),
          ...(pages === "" ? [] : [pages]),
        ].join(". ");
  const who = rules
    .map(
      (rule) => `${rule.port} from ${rule.sources.length > 0 ? listText(rule.sources) : "no one"}`,
    )
    .join("; ");
  return networkStep(
    "network-filter",
    title,
    networkFilterFields(p),
    blocker,
    networkFilterInPlace(facts, p),
    `OpsCrew's chain ${networkFilterChain(p.interface)}, jumped to from Docker's DOCKER-USER, ${ports.length === 0 ? "drops every" : `admits new connections to ${p.address} only from the addresses listed per port (${who}) and drops every other`} new connection to ${p.address}, on any port, whichever interface it arrives on. ${networkFilterScriptPath(p.interface)} rebuilds it in one change; ${networkFilterService(p.interface)} runs it at boot before Docker, and Docker requires that unit, so Docker never publishes a port on the private address without the filter.`,
  );
}

/**
 * The `admin-ports` step of `planNetwork` (120): the devices' ufw rules to a native game's pages;
 * without a rule left, OpsCrew's own go. With `closing` it only takes rules away and adds none, and
 * its script says when ufw is off on a server OpsCrew created, which the facts don't show.
 */
function adminPortsStep(
  facts: HostFacts,
  p: AdminPortsParams,
  blocker: HostFinding | undefined,
  closing: boolean,
): HostStep {
  const wanted = adminPortRules(p);
  const found = adminPortRulesOn(facts, p.interface);
  if (closing) {
    const gone = found.filter((rule) => !wanted.includes(rule));
    return networkStep(
      "admin-ports",
      `Close the game's admin pages on ${p.address} to every device that isn't granted them`,
      {
        ...networkFilterFields({ ...p, rules: [...p.rules] }),
        closing: true,
        ...(facts.privilege === "docker" ? { sayUfwOff: true } : {}),
      },
      blocker,
      facts.network !== null && gone.length === 0,
      `OpsCrew's own ufw rules for devices no longer granted a page are removed${gone.length === 0 ? "" : ` (${gone.map((rule) => `ufw allow ${rule}`).join("; ")})`}. None is added. Your own rules stay.`,
    );
  }
  const inPlace = facts.network !== null && sameList(found, wanted);
  return networkStep(
    "admin-ports",
    wanted.length === 0
      ? `Let no device open an admin page of the game on ${p.address}`
      : pagesOpened(p.rules, p.address),
    networkFilterFields({ ...p, rules: [...p.rules] }),
    blocker,
    inPlace,
    wanted.length === 0
      ? `OpsCrew's ufw rules for admin pages on ${p.interface} ("${UFW_ADMIN_PAGE_COMMENT}") are removed. Your own rules stay.`
      : `One ufw rule per device, marked "${UFW_ADMIN_PAGE_COMMENT}", lets in only connections that arrive on ${p.interface} from the device's own address (${wanted.map((rule) => `ufw allow ${rule}`).join("; ")}). ufw keeps the port closed to everyone else, and OpsCrew's rules for a device no longer granted are removed. Your own rules stay.`,
  );
}

/**
 * The host plan of the app's private network on one server (ADR 0022): the `network` step, from
 * the parameters the agents derive from the plan (`NetworkStepParams`), then, with `filter`, the
 * `network-filter` step that lets only the app's servers and the granted devices reach what Docker
 * publishes on the private address and drops every other new connection to it (with an empty rule
 * list, only that default deny). It works with every way the
 * login becomes root, Docker included (the servers OpsCrew creates). From the facts read without
 * root it checks the routes (one overlapping the network's `/24` is a finding that says to change
 * `network.range`), the firewalls (another than ufw is a finding naming what the network needs)
 * and, for the filter, Docker's firewall (it needs the `DOCKER-USER` chain). A step is in place
 * when the state read as root (`HostFacts.network`, through Docker when `inspectHost` had the
 * image) is the plan's; without that state it is planned as a change, and its check on the server
 * skips it when all is in place. The server's private key is never in the plan; apply passes it
 * as the `wireguardKey` secret. Findings say to run `command` again once fixed.
 *
 * With `adminPorts`, who may open each admin page of a game that runs without Docker (120), or
 * when the server still has such a rule of OpsCrew's on the interface, the `admin-ports` step comes
 * first: a firewall that wouldn't keep others out stops the plan before anything changes. A plan
 * that only takes access away (`closing`) isn't stopped by that, and its step adds no rule.
 */
export function planNetwork(
  facts: HostFacts,
  input: {
    app: string;
    network: NetworkStepParams;
    filter?: NetworkFilterParams;
    adminPorts?: NetworkFilterRule[] | undefined;
    closing?: boolean | undefined;
  },
  command: string,
): HostPlan {
  const { f, findings, found } = networkPlanStart(facts, input.app, command);
  const p = parseInput(
    NetworkStepParamsSchema,
    input.network,
    "The private network's settings for this server are not valid",
    "Run opscrew design again to make the network's settings, then provision.",
  );
  const filter =
    input.filter === undefined
      ? undefined
      : parseInput(
          NetworkFilterParamsSchema,
          input.filter,
          "The private network's filter for this server is not valid",
          "Run opscrew design again to make the network's settings, then provision.",
        );
  if (
    filter !== undefined &&
    (filter.interface !== p.interface || filter.address !== hostAddress(p.address))
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The private network's filter must be for this server's interface and private address.",
      { hint: "Run opscrew design again to make the network's settings, then provision." },
    );
  }
  if (found.length === 0) found.push(...platformFindings(f, findings));
  if (found.length === 0 && f.firewall.foreign.length > 0) {
    found.push(findings.networkOtherFirewall(f.firewall.foreign, p));
  }
  const clashes = clashingRoutes(f.ipv4Routes, p);
  if (found.length === 0 && clashes.length > 0) {
    found.push(findings.networkRangeTaken(networkRange(p.address), clashes));
  }
  const backend = f.webFilter.backend;
  if (found.length === 0 && filter !== undefined && backend !== "iptables") {
    found.push(findings.networkFilterBackend(backend));
  }
  const address = hostAddress(p.address);
  const adminPorts =
    input.adminPorts === undefined && adminPortRulesOn(f, p.interface).length === 0
      ? undefined
      : parseInput(
          NetworkFilterParamsSchema,
          { interface: p.interface, address, rules: input.adminPorts ?? [] },
          "The admin pages' ports for this server are not valid",
          "Check adminPorts in the plan, then run the command again.",
        );
  const closing = input.closing === true;
  if (found.length === 0 && adminPorts !== undefined && !closing) {
    const blocker = adminPortsBlocker(f, adminPorts, findings);
    if (blocker !== undefined) found.push(blocker);
  }
  const peers = p.peers.map((peer) => peer.name).sort();
  const title = `Join the private network as ${p.address} on WireGuard interface ${p.interface} (UDP port ${p.port})${peers.length > 0 ? `, linked to ${listText(peers)}` : ""}`;
  const item = networkStep(
    "network",
    title,
    networkStepFields(p),
    found[0],
    networkInPlace(f, p),
    `Installs wireguard-tools when it is missing. The server's private key reaches it only while this plan is applied, on standard input (never in this plan), into ${networkKeyPath(p.interface)}, which only root can read; the configuration ${networkConfigPath(p.interface)} holds no key. ${networkUnit(p.interface)} starts at boot, and Docker starts after it (a drop-in that wants it without requiring it), so the services published on the private address come up after a reboot. Peers change without dropping the link. ${(p.removedPeers ?? []).length === 0 ? "" : `Preshared keys left on the server for ${listText([...new Set(p.removedPeers)].sort())}, no longer linked to it, are deleted. `}ufw opens UDP port ${p.port} to every address (WireGuard answers nothing without a valid key) and SSH (port ${p.sshPort}) on ${p.interface}${p.localPorts.length > 0 ? `, and lets this server's own Docker networks (${listText([...DOCKER_POOLS])}) reach the services published on the private address (TCP ${listText([...new Set(p.localPorts)].sort((a, b) => a - b).map(String))})` : ""}, marked "${UFW_NETWORK_COMMENT}", "${UFW_NETWORK_SSH_COMMENT}" and "${UFW_NETWORK_LOCAL_COMMENT}".`,
  );
  const steps = [
    ...(adminPorts === undefined ? [] : [adminPortsStep(f, adminPorts, found[0], closing)]),
    item,
    ...(filter === undefined ? [] : [networkFilterStep(f, filter, found[0])]),
  ];
  return networkPlan(input.app, steps, found);
}

/** {@link planNetworkRemoval}'s interface: the one that goes, and those that stay. */
const NetworkRemovalInputSchema = z
  .object({
    network: z.object({
      interface: NetworkInterfaceSchema,
      otherInterfaces: z.array(NetworkInterfaceSchema),
    }),
    filter: z.object({ interface: NetworkInterfaceSchema }),
  })
  .refine(
    (p) =>
      p.filter.interface === p.network.interface &&
      !p.network.otherInterfaces.includes(p.network.interface),
    { message: "the filter must be the interface's, which is not among those that stay" },
  );

/**
 * The host plan that removes one private network's interface from a server whose member left that
 * network (feature 020: the monitoring server another environment owns, once this environment
 * turned monitoring off or was destroyed), with the parameters the agents derive
 * (`networkRemovalSteps`): the interface's filter, then the interface with its key and firewall
 * rules, Docker's drop-in keeping `otherInterfaces`. `app` is the app whose network it is: the host
 * record names it, and an interface the record gives another app is refused. A step is in place
 * when the state read as root no longer has it; without that state it is planned as a change, and
 * its check on the server skips it when it is done. Findings say to run `command` again once fixed.
 */
export function planNetworkRemoval(
  facts: HostFacts,
  input: {
    app: string;
    network: { interface: string; remove: true; otherInterfaces: readonly string[] };
    filter: { interface: string; remove: true };
  },
  command: string,
): HostPlan {
  const { f, found } = networkPlanStart(facts, input.app, command);
  const p = parseInput(
    NetworkRemovalInputSchema,
    input,
    "The private network's interface to remove is not valid",
    "This is a problem in OpsCrew; please report it.",
  );
  const iface = p.network.interface;
  const owner = f.record?.networks?.[iface];
  if (owner !== undefined && owner !== input.app) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The WireGuard interface ${iface} on this server is the private network of the OpsCrew app "${owner}", so OpsCrew does not remove it for "${input.app}". Nothing was changed.`,
      { hint: `Run \`${command}\` in the project of "${owner}" to change its network.` },
    );
  }
  const [removeFilter, removeInterface] = interfaceRemoval(
    iface,
    [...p.network.otherInterfaces].sort(),
    "app",
  );
  // Undefined when the state was not read as root: then each is planned as a change.
  const present = (items: readonly { name: string }[] | undefined) =>
    items?.some((item) => item.name === iface);
  const stated = (item: HostStep, there: boolean | undefined): HostStep =>
    found[0] !== undefined
      ? { ...item, state: "blocked", reason: found[0].message }
      : there === false
        ? { ...item, state: "in-place", reason: "Already removed." }
        : item;
  const steps = [
    stated(removeFilter, present(f.network?.filters)),
    stated(removeInterface, present(f.network?.interfaces)),
  ];
  return networkPlan(input.app, steps, found);
}

/**
 * The public SSH rules for the port that are OpsCrew's (comment `opscrew-ssh`; on a server
 * OpsCrew created also cloud-init's uncommented one), as `ufw allow` takes them.
 */
function publicSshRulesOf(facts: HostFacts, p: PublicSshParams): string[] {
  const own = new RegExp(
    `^allow (${p.sshPort}/tcp|from [0-9a-f.:/]+ to any port ${p.sshPort} proto tcp)$`,
  );
  return facts.firewall.ufwRules.flatMap((item) => {
    const ours =
      (item.comment === UFW_SSH_COMMENT && own.test(item.rule)) ||
      (p.cloudServer && item.comment === null && item.rule === `allow ${p.sshPort}/tcp`);
    return ours ? [item.rule.slice("allow ".length)] : [];
  });
}

/**
 * A one-step host plan that closes or opens public SSH on a server of the private network (the
 * `public-ssh` step, ADR 0022). Closing removes ufw's public rules for the SSH port that are
 * OpsCrew's and keeps SSH on the network's interface; opening puts the rules back for
 * `allowedCidrs`. It runs under the dead-man switch: when new logins fail, the server puts the
 * rules back on its own. The step is in place when ufw's rules, read as root, already are as
 * planned; without them it is planned as a change. Findings say to run `command` again once fixed.
 */
export function planPublicSsh(
  facts: HostFacts,
  input: { app: string; publicSsh: PublicSshParams },
  command: string,
): HostPlan {
  const { f, found } = networkPlanStart(facts, input.app, command);
  const p = parseInput(
    PublicSshParamsSchema,
    input.publicSsh,
    "The public SSH settings for this server are not valid",
    "This is a problem in OpsCrew; please report it.",
  );
  // Through Docker, ufw's rules are read only with the root image (with the network's state).
  const rulesRead = f.privilege !== "docker" || f.network !== null;
  const want = publicSshRules(p);
  const allowed = (rule: string) =>
    f.firewall.ufwRules.some((item) => item.rule === `allow ${rule}`);
  const inPlace =
    rulesRead &&
    publicSshRulesOf(f, p).every((rule) => want.includes(rule)) &&
    (p.open ? want.every(allowed) : f.firewall.ufw === "active" && allowed(networkSshRule(p)));
  const sources = listText([...new Set(p.allowedCidrs)].sort());
  const title = p.open
    ? `Open SSH (port ${p.sshPort}) to ${sources} again`
    : `Close public SSH (port ${p.sshPort}): SSH answers only on the private network (${p.interface})`;
  const reason = p.open
    ? `ufw allows SSH from ${sources} again, marked "${UFW_SSH_COMMENT}", before it removes OpsCrew's other public rules for the port. The SSH rule on ${p.interface} stays.`
    : `ufw's public rules for port ${p.sshPort} that OpsCrew added ("${UFW_SSH_COMMENT}"${p.cloudServer ? ", and cloud-init's" : ""}) are removed; the rule on ${p.interface} stays, so SSH answers on the private network only. Your own rules stay.`;
  const item = networkStep(
    "public-ssh",
    title,
    publicSshFields(p),
    found[0],
    inPlace,
    `${reason} The change runs under the automatic undo: when new SSH logins fail, the server puts the previous rules back on its own.`,
  );
  return networkPlan(input.app, [item], found);
}

/**
 * A one-step host plan of the `data-volume` step (feature 076, plan design 4): a created storage
 * server's volume (`devicePath`, `sizeGb`), found only by that path, formatted as ext4 only when
 * empty, mounted at `/srv/storage` by UUID and marked; or a folder of a server the user owns
 * (`dir`, `mount`), only checked and marked. `facts` are {@link inspectDataVolume}'s of the
 * storage folder. The step is in place when the folder is mounted (or needs not be), carries this
 * app's and server's marker and, on a volume, the file system fills a disk of the planned size; it
 * is blocked when the marker names another app or server.
 */
export function planDataVolume(facts: DataVolumeFacts, input: DataVolumeInput): HostPlan {
  const f = parseInput(
    DataVolumeFactsSchema,
    facts,
    "The storage folder's facts are not valid",
    "Inspect the server again with OpsCrew before planning.",
  );
  const p = dataVolumeParams(
    parseInput(
      DataVolumeInputSchema,
      input,
      "The storage settings for this server are not valid",
      "Check the storage server's settings in opscrew/plan.yaml, then run the command again.",
    ),
  );
  const found: HostFinding[] = [];
  const where = "dir" in p ? p.dir : p.mountPoint;
  if (f.marker !== null && f.marker !== p.marker) {
    found.push({
      code: "data-volume-foreign",
      message: `${where} is marked "${f.marker}", not "${p.marker}": it belongs to another app or server.`,
      hint: "Check that the plan names the right volume or folder; OpsCrew never writes to another app's.",
    });
  }
  const marked = f.marker === p.marker;
  let item: HostStep;
  if ("dir" in p) {
    const title = `Check ${p.dir} as the storage folder${p.mount ? " (a mount point)" : ""} and mark it`;
    item = networkStep(
      "data-volume",
      title,
      p,
      found[0],
      marked && (!p.mount || f.mounted),
      `OpsCrew checks that ${p.dir} exists, that it and every folder above it belong to root and nobody else can write to them${p.mount ? ", that it is a mount point" : ""} and that it has at least 1 GiB free, then writes its marker ${DATA_VOLUME_MARKER_FILE} there. Nothing is formatted or mounted.`,
    );
  } else {
    const gb = p.sizeBytes / GIB;
    const sized =
      f.diskBytes !== null &&
      Math.abs(f.diskBytes - p.sizeBytes) <= GIB &&
      f.filesystemBytes !== null;
    const full = sized && (f.diskBytes ?? 0) - (f.filesystemBytes ?? 0) <= DATA_VOLUME_GROW_SLACK;
    const grow = f.mounted && marked && sized && !full;
    item = networkStep(
      "data-volume",
      grow
        ? `Grow the storage volume's file system to ${gb} GB, while mounted at ${p.mountPoint}`
        : `Mount the storage volume (${gb} GB) at ${p.mountPoint}`,
      p,
      found[0],
      f.mounted && marked && full,
      grow
        ? `resize2fs grows the ext4 file system on ${p.devicePath} to the volume's new size; the files stay.`
        : `OpsCrew finds the volume only at ${p.devicePath} and checks that it is a whole, unused disk of ${gb} GB and not the root disk. It formats it as ext4 labelled ${DATA_VOLUME_LABEL} only when blkid finds nothing on it, never with a force flag; a disk that holds anything else but OpsCrew's own stops the step. It makes the empty ${p.mountPoint} immutable, so nothing is written to the root disk there while the volume is missing, mounts the volume there by UUID with nofail through /etc/fstab, and writes its marker ${DATA_VOLUME_MARKER_FILE}.`,
    );
  }
  return networkPlan(p.app, [item], found);
}

/**
 * A one-step host plan of the `storage` step (feature 076, plan designs 5 and 7), after the
 * `data-volume` step: for `sftp-links` the app's SFTP login (the group {@link STORAGE_GROUP}, the
 * user {@link STORAGE_SFTP_USER} chrooted to `<root>/<app>`, its key usable only from the private
 * network, its sshd drop-in), for `s3` Garage's folder; then the storage edge, `input.files` as
 * iac-templates' `renderStorageEdge` renders them with `facts.group.gid` and the deploy user's ids
 * in `facts.deploy`. `facts` are {@link inspectStorageServer}'s. Blocked when the server is another
 * app's storage server, when the SFTP user (`sftp-links`) or the edge's folder is there without a
 * record naming this app, or (`sftp-links`) when sshd's AllowUsers or AllowGroups would keep the
 * SFTP user out. Otherwise a change: the apply's check finds it in place.
 */
export function planStorage(facts: StorageFacts, input: StorageInput): HostPlan {
  const f = parseInput(
    StorageFactsSchema,
    facts,
    "The storage server's facts are not valid",
    "Inspect the server again with OpsCrew before planning.",
  );
  const i = parseInput(
    StorageInputSchema,
    input,
    "The storage server's settings are not valid",
    "Check the storage server's settings in opscrew/plan.yaml, then run the command again.",
  );
  if (f.group === null) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The server has no group ${STORAGE_GROUP} and no free system group id for it, so OpsCrew cannot set up the storage server there.`,
      {
        hint: "Free a system group id (100 to 999, unless /etc/login.defs sets other bounds), then run the command again.",
      },
    );
  }
  const links = i.kind === "sftp-links";
  const found: HostFinding[] = [];
  if (f.owner !== null && f.owner !== i.app) {
    found.push({
      code: "storage-taken",
      message: `This server is the storage server of the OpsCrew app "${f.owner}", and a storage server holds one app's files.`,
      hint: "Give this app a storage server of its own.",
    });
  } else if (f.owner === null) {
    const there = [
      ...(links && f.user ? [`The user ${STORAGE_SFTP_USER}`] : []),
      ...(f.edge ? [`The folder ${STORAGE_EDGE_DIR}`] : []),
    ];
    for (const what of there) {
      found.push({
        code: "storage-not-opscrew",
        message: `${what} is already on this server, and OpsCrew's record ${STORAGE_OWNER_FILE} does not name "${i.app}", so it is not this app's.`,
        hint: "Remove it, or use another server for the app's storage, then run the command again.",
      });
    }
  }
  if (links) {
    const lines = [
      ...(f.allowUsers.length > 0 && !allowedBy([STORAGE_SFTP_USER], f.allowUsers, true)
        ? [`AllowUsers ${[...f.allowUsers, STORAGE_SFTP_USER].join(" ")}`]
        : []),
      ...(f.allowGroups.length > 0 && !allowedBy([STORAGE_GROUP], f.allowGroups, false)
        ? [`AllowGroups ${[...f.allowGroups, STORAGE_GROUP].join(" ")}`]
        : []),
    ];
    if (lines.length > 0) {
      found.push({
        code: "storage-sshd-allow",
        message: `sshd's ${listText(lines.map((line) => line.split(" ")[0] ?? line))} on this server would keep the SFTP user ${STORAGE_SFTP_USER} out.`,
        hint: `Let it in through sshd's settings (${lines.join("; ")}), then run the command again.`,
      });
    }
  }
  const { gid, exists } = f.group;
  const appDir = `${i.root}/${i.app}`;
  const site = `https://${i.hostname}`;
  const record = `OpsCrew first checks that ${i.root} carries the marker ${DATA_VOLUME_MARKER_FILE} of this app and server, and makes nothing otherwise; then it records "${i.app}" as this storage server's app in ${STORAGE_OWNER_FILE}. ${exists ? `It keeps the group ${STORAGE_GROUP} (gid ${gid}, already there)` : `It makes the group ${STORAGE_GROUP} with gid ${gid}`}${links ? ", whose files Caddy reads" : ""}.`;
  const edge = `Then the storage edge: its files in ${STORAGE_EDGE_DIR} (root:root, 0755), each 0644, ${links ? `its keys folder ${STORAGE_EDGE_DIR}/${STORAGE_KEYS_FOLDER} (the deploy user's, 0700: the link verifier reads links.keys there), made before Docker starts the edge` : `the Docker network ${STORAGE_EDGE_NETWORK}, on which Caddy reaches Garage`}, docker compose up, and a check that Caddy answers on port 80. ${DOCKER_IPV6_TEXT}`;
  const params: HostStep["params"] = {
    kind: i.kind,
    app: i.app,
    server: i.server,
    root: i.root,
    hostname: i.hostname,
    gid,
    ...(i.kind === "sftp-links"
      ? {
          dropIn: storageSftpDropIn(i.root, i.app),
          keyLine: storageKeyLine(i.networkRange, i.publicKey),
          ...(i.previousPublicKey !== undefined
            ? { previousKeyLine: storageKeyLine(i.networkRange, i.previousPublicKey) }
            : {}),
        }
      : {}),
    ...Object.fromEntries(i.files.map((file) => [`${ADDON_FILE_PARAM}${file.path}`, file.content])),
  };
  const item =
    i.kind === "sftp-links"
      ? networkStep(
          "storage",
          `Set up the storage server for ${i.app}: SFTP for the app from the private network, and the storage edge at ${site}`,
          params,
          found[0],
          false,
          `${record} It makes the SFTP user ${STORAGE_SFTP_USER} in that group, with no password, no shell (/usr/sbin/nologin) and home /; ${appDir} (root:root, 0755: the SFTP user's chroot) and ${appDir}/files (${STORAGE_SFTP_USER}:${STORAGE_GROUP}, 0750: the app's files, new files 0640 and folders 0750); and ${STORAGE_KEYS_FILE} (root:root, 0644, in a folder of root's) with the app's SFTP key, usable only for SFTP and only from the private network ${i.networkRange}. The login's settings go in ${STORAGE_DROP_IN}: chrooted to ${appDir} and starting in /files, no symbolic or hard links, the key only, no terminal and no forwarding. They are checked with sshd -t and applied under the automatic undo: when new SSH logins fail, the server puts the previous settings back on its own. ${edge}`,
        )
      : networkStep(
          "storage",
          `Set up the storage server for ${i.app}: the storage edge at ${site}, in front of Garage`,
          params,
          found[0],
          false,
          `${record} It makes ${appDir} (root:root, 0755) and ${appDir}/garage (root:root, 0700: Garage's data, on the storage folder). ${edge}`,
        );
  return networkPlan(i.app, [item], found);
}

/**
 * A one-step host plan that joins (or leaves, with `remove: true`) a Tailscale or self-hosted
 * Headscale mesh network on the server (`tailscale-mesh`, feature 056). Holds zero secrets: the
 * pre-auth key reaches the server strictly on stdin at apply time (`ApplySecrets.tailscaleAuthKey`)
 * and is passed via `tailscale up --auth-key=file:/run/opscrew-tailscale.key`.
 */
export function planTailscaleMesh(
  facts: HostFacts,
  input: { app: string; mesh: TailscaleMeshParams },
  command: string,
): HostPlan {
  const { f, findings, found } = networkPlanStart(facts, input.app, command);
  const p = parseInput(
    TailscaleMeshParamsSchema,
    input.mesh,
    "The mesh network settings for this server are not valid",
    "Run opscrew vpn mesh again to make a fresh host plan.",
  );
  if (found.length === 0) found.push(...platformFindings(f, findings));
  const providerName = p.provider === "headscale" ? "Headscale" : "Tailscale";
  const tagsText = [...new Set(p.tags)].sort().join(", ");
  const hasUfwSshRule = f.firewall.ufwRules.some(
    (item) => item.rule === `allow in on ${TAILSCALE_INTERFACE} to any port ${p.sshPort} proto tcp`,
  );
  const ts = f.tailscale;
  const ufwOk = f.firewall.ufw !== "active" || hasUfwSshRule;
  const tagsOk = ts !== undefined && p.tags.every((tag) => ts.tags.includes(tag));
  const liveCtrl = normalizeControlUrl(ts?.controlUrl);
  const expectedCtrl = normalizeControlUrl(p.controlUrl);
  const controlUrlOk =
    p.provider === "headscale"
      ? liveCtrl === expectedCtrl
      : liveCtrl === "" || liveCtrl === TAILSCALE_DEFAULT_CONTROL_URL;
  const dropInOk = ts?.dockerDropInPresent !== false;
  const netfilterOffOk = ts?.netfilterMode === "off";
  const inPlace =
    p.remove === true
      ? p.headscalePolicy === undefined &&
        ts !== undefined &&
        (!ts.running || ts.backendState !== "Running") &&
        !hasUfwSshRule &&
        ts.dockerDropInPresent !== true
      : p.headscalePolicy === undefined &&
        ts !== undefined &&
        ts.installed &&
        ts.running &&
        ts.backendState === "Running" &&
        ts.hostname === p.hostname &&
        tagsOk &&
        controlUrlOk &&
        netfilterOffOk &&
        dropInOk &&
        ufwOk;
  const title =
    p.remove === true
      ? p.headscalePolicy !== undefined
        ? `Leave the ${providerName} mesh network (${TAILSCALE_INTERFACE}), remove OpsCrew's Headscale ACL section, and remove its ufw SSH rule`
        : `Leave the ${providerName} mesh network (${TAILSCALE_INTERFACE}) and remove its ufw SSH rule`
      : p.headscalePolicy !== undefined
        ? `Join the ${providerName} mesh network as ${p.hostname} (${tagsText}), apply Headscale ACL policy via CLI, and allow SSH on ${TAILSCALE_INTERFACE}`
        : `Join the ${providerName} mesh network as ${p.hostname} (${tagsText}) and allow SSH on ${TAILSCALE_INTERFACE}`;
  const reason =
    p.remove === true
      ? `Logs out of ${providerName} (tailscale logout), removes the Docker drop-in (${TAILSCALE_DOCKER_DROP_IN}) and the ufw SSH rule for port ${p.sshPort} on ${TAILSCALE_INTERFACE}${
          p.headscalePolicy !== undefined
            ? ", and removes OpsCrew's managed section from the Headscale ACL policy via Headscale's CLI"
            : ""
        }.`
      : `Installs tailscale from Tailscale's official apt repository when missing, joins ${
          p.provider === "headscale" ? `Headscale (${p.controlUrl})` : "Tailscale"
        } as ${p.hostname} with tags ${tagsText} and --netfilter-mode=off (so ufw and OpsCrew's ${TAILSCALE_INTERFACE} filter are the only firewall rules) using a pre-auth key supplied on standard input at apply time (never in this plan, logs, or command lines), installs Docker's drop-in (${TAILSCALE_DOCKER_DROP_IN}) so Docker waits for tailscaled and ${TAILSCALE_INTERFACE} after a reboot,${
          p.headscalePolicy !== undefined
            ? " validates and applies the merged Headscale ACL policy via Headscale's CLI,"
            : ""
        } and allows SSH (port ${p.sshPort}) on ${TAILSCALE_INTERFACE} in ufw.`;
  const item = networkStep(
    "tailscale-mesh",
    title,
    tailscaleMeshFields(p),
    found[0],
    inPlace,
    reason,
  );
  return networkPlan(input.app, [item], found);
}

/**
 * The host plan that installs (or updates) ONLY OpsCrew's host-side `network-filter` on
 * `tailscale0` for a mesh-only app (feature 056): admits only the app's own mesh nodes to
 * server-to-server ports and only OpsCrew-recorded operator devices to operator ports, dropping
 * every other new connection to the server's tailnet address even when no tailnet ACL policy is
 * applied or the tailnet has an allow-all rule. Installs zero WireGuard steps.
 */
export function planMeshNetworkFilter(
  facts: HostFacts,
  input: { app: string; filter: NetworkFilterParams },
  command: string,
): HostPlan {
  const { f, findings, found } = networkPlanStart(facts, input.app, command);
  const filter = parseInput(
    NetworkFilterParamsSchema,
    input.filter,
    "The mesh network's filter for this server is not valid",
    "Run opscrew vpn mesh and provision again to refresh the mesh network filter.",
  );
  if (filter.interface !== TAILSCALE_INTERFACE) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `planMeshNetworkFilter only manages the ${TAILSCALE_INTERFACE} interface (got "${filter.interface}").`,
    );
  }
  if (found.length === 0) found.push(...platformFindings(f, findings));
  const backend = f.webFilter.backend;
  if (found.length === 0 && backend !== "iptables") {
    found.push(findings.networkFilterBackend(backend));
  }
  return networkPlan(input.app, [networkFilterStep(f, filter, found[0])], found);
}

/**
 * The host plan that installs (or updates) OpsCrew's fail-closed `DOCKER-USER` filter for a
 * managed cloud load balancer's private subnet (Feature 058 Wave A, e.g. Hetzner `10.10.1.0/24`):
 * admits only the load balancer's private IP to the web proxy port on this server's private IP
 * and drops every other new connection to that private IP.
 */
export function planLoadBalancerPrivateFilter(
  facts: HostFacts,
  input: {
    app: string;
    address: string;
    loadBalancerIp: string;
    port?: number;
    healthPort?: number;
  },
  command: string,
): HostPlan {
  const { f, findings, found } = networkPlanStart(facts, input.app, command);
  const targetPort = input.port ?? 18090;
  const rules =
    input.healthPort !== undefined && input.healthPort !== targetPort
      ? [
          { port: targetPort, sources: [input.loadBalancerIp] },
          { port: input.healthPort, sources: [input.loadBalancerIp] },
        ]
      : [{ port: targetPort, sources: [input.loadBalancerIp] }];
  const filter = parseInput(
    NetworkFilterParamsSchema,
    {
      interface: LB_PRIVATE_INTERFACE,
      address: input.address,
      rules,
    },
    "The load balancer private-network filter for this server is not valid",
    "Run opscrew provision again to refresh the load balancer private-network filter.",
  );
  if (found.length === 0) found.push(...platformFindings(f, findings));
  const backend = f.webFilter.backend;
  if (found.length === 0 && backend !== "iptables") {
    found.push(findings.networkFilterBackend(backend));
  }
  return networkPlan(input.app, [networkFilterStep(f, filter, found[0])], found);
}

/**
 * The host plan that removes OpsCrew's `DOCKER-USER` filter for a managed cloud load balancer's
 * private subnet (`lb-private`) when rolling off a managed load balancer.
 */
export function planLoadBalancerPrivateFilterRemoval(
  facts: HostFacts,
  input: { app: string },
  command: string,
): HostPlan {
  const { found } = networkPlanStart(facts, input.app, command);
  const base: HostStep = {
    id: "network-filter",
    title: `Remove OpsCrew's load balancer private-network filter (${LB_PRIVATE_INTERFACE})`,
    state: "change",
    scope: "app",
    params: { interface: LB_PRIVATE_INTERFACE, remove: true },
    reason: `Removes OpsCrew's DOCKER-USER chain ${networkFilterChain(LB_PRIVATE_INTERFACE)}, its script, its systemd unit instance, and Docker's drop-in for it.`,
  };
  const step: HostStep =
    found[0] !== undefined ? { ...base, state: "blocked", reason: found[0].message } : base;
  return networkPlan(input.app, [step], found);
}

/**
 * A one-step host plan that updates a server's own nftables firewall in place (issue #62,
 * `firewallCheck: "server"`): rewrites `/etc/opscrew/firewall.nft` in the same form the first boot
 * writes, reloads `opscrew-firewall.service` (which replaces only `inet opscrew-firewall` in one
 * transaction), and writes `/etc/opscrew/firewall-networks.json` (0600, owned by root) beside it.
 * Runs under the dead-man switch: if new SSH logins fail, the server restores both
 * `/etc/opscrew/firewall.nft` (reloaded) and `/etc/opscrew/firewall-networks.json` on its own.
 *
 * When `input.current` (read from `/etc/opscrew/firewall-networks.json` over SSH) already matches
 * `input.serverFirewall`, the step is planned as `in-place`; otherwise as `change` (and the
 * step's `check` script on the server also skips it if the files and live table already match).
 */
export function planServerFirewall(
  facts: HostFacts,
  input: {
    app: string;
    serverFirewall: ServerFirewallParams;
    current?: ServerFirewallNetworksRecord | undefined;
  },
  command: string,
): HostPlan {
  const { f, findings, found } = networkPlanStart(facts, input.app, command);
  const p = parseInput(
    ServerFirewallParamsSchema,
    input.serverFirewall,
    "The server firewall networks are not valid",
    "This is a problem in OpsCrew; please report it.",
  );
  found.push(
    ...publicPortHostFindings(
      f,
      p.publicPorts ?? [],
      {
        app: input.app,
        sshPorts: serverSshPorts(f),
        wireguardPort: p.wireguardPort,
        checkOtherApps: true,
      },
      findings,
    ),
  );
  const inPlace = input.current !== undefined && sameServerFirewallNetworks(input.current, p);
  const some = (list: readonly string[]) =>
    list.length === 0
      ? "none"
      : list.length <= 6
        ? listText(list)
        : `${list.slice(0, 5).join(", ")} and ${list.length - 5} more`;
  const summary = [
    `SSH: ${some(p.ssh)}`,
    `web ports (80/443): ${some(p.web)}`,
    ...(p.wireguardPort !== undefined ? [`WireGuard: UDP ${p.wireguardPort}`] : []),
    ...(p.publicPorts !== undefined && p.publicPorts.length > 0
      ? [`public ports: ${some(p.publicPorts)}`]
      : []),
    ...(p.balancerSource !== undefined ? [`the load balancer: ${p.balancerSource}`] : []),
  ].join("; ");
  const title = `Update the server's own firewall (${SERVER_FIREWALL_RULES})`;
  const reason = `Rewrites ${SERVER_FIREWALL_RULES} (${summary}), reloads ${SERVER_FIREWALL_SERVICE} (replacing only ${SERVER_FIREWALL_TABLE}), and records the applied networks in ${SERVER_FIREWALL_NETWORKS_FILE}. Runs under the automatic undo: when new SSH logins fail, the server puts the previous rules and networks record back on its own.`;
  const item = networkStep(
    "server-firewall",
    title,
    serverFirewallFields(p),
    found[0],
    inPlace,
    reason,
  );
  return networkPlan(input.app, [item], found);
}

/**
 * A one-step host plan that sets up the interface of a provider's private network inside a server
 * (feature 126, D12): one netplan file matched by the interface's MAC address, with the address
 * only, never a route or a DNS server. Runs under the dead-man switch. `inPlace` is what
 * `readPrivateInterface` read on the server just now.
 */
export function planPrivateInterface(
  facts: HostFacts,
  input: { app: string; mac: string; address: string; inPlace?: boolean },
  command: string,
): HostPlan {
  const { f, findings, found } = networkPlanStart(facts, input.app, command);
  const p = parseInput(
    PrivateInterfaceParamsSchema,
    { mac: input.mac, address: input.address },
    "The private network's interface is not valid",
    "This is a problem in OpsCrew; please report it.",
  );
  if (found.length === 0) found.push(...platformFindings(f, findings));
  const item = networkStep(
    "private-interface",
    `Set up the provider's private network on this server (${p.address})`,
    { ...p },
    found[0],
    input.inPlace === true,
    `Writes ${PRIVATE_INTERFACE_FILE} for the interface ${p.mac}: the address ${p.address}, no route and no DNS server, so this server is still reached over its public address. Runs under the automatic undo: unless a new SSH login works, the server takes the change back on its own. Nothing restarts.`,
  );
  return networkPlan(input.app, [item], found);
}

/** The read-only script that tells whether a {@link planPrivateInterface} step is in place. */
export function privateInterfaceCheck(plan: HostPlan): string {
  const item = plan.steps.find(({ id }) => id === "private-interface");
  if (item === undefined) throw new Error("This plan has no private-interface step.");
  return stepScripts(plan, item).check;
}

/**
 * A one-step host plan that gives a device its own login to one of the app's databases, or (with
 * `remove`) takes it away (the `grant` step, ADR 0022, research R6a): fixed statements run through
 * `docker compose -p <app> exec -T <service>` as the deploy user, the engine's administrator
 * signed in from the container's own environment. The login's password is never in the plan:
 * apply passes it as the `grantPassword` secret. Whether the login already has that access is
 * known only on the server: `inPlace` is what `readGrant` read there just now (the step is then in
 * place); without it the step is planned as a change, and its check skips it when it is in place.
 * With `secretsChanged` (the password is new on this computer, which the check cannot see) the
 * step is a change with the `rewrite` parameter: its check never skips it, so the password is set.
 * Findings say to run `command` again once fixed.
 *
 * Access `monitor` (feature 020) is OpsCrew's monitoring login `opscrew_monitor` on Postgres:
 * `LOGIN`, at most 3 connections and `pg_monitor`, its password passed as the
 * `monitoringPostgresPassword` secret.
 */
export function planGrant(
  facts: HostFacts,
  input: { app: string; grant: GrantParams; inPlace?: boolean; secretsChanged?: boolean },
  command: string,
): HostPlan {
  const { found } = networkPlanStart(facts, input.app, command);
  const p = parseInput(
    GrantParamsSchema,
    input.grant,
    "The device's database login is not valid",
    "This is a problem in OpsCrew; please report it.",
  );
  const engine = grantEngine(p);
  const exec = `through docker compose -p ${input.app} exec as the deploy user`;
  const stdin =
    "Its password reaches the database only while this plan is applied, on standard input (never in this plan or on a command line). The app's own login is not touched.";
  const title = p.remove
    ? `Remove the login "${p.login}" from ${p.service} (${engine.title})`
    : p.access === "monitor"
      ? `Let OpsCrew's monitoring read the statistics of ${p.service} (${engine.title}) with its own login "${p.login}"`
      : `Give the login "${p.login}" ${p.access === "read-only" ? "read-only" : "full"} access to ${p.service} (${engine.title})`;
  // PostgreSQL before 15 gives every login this right.
  const closed =
    p.kind === "postgres"
      ? " Where every login may create in `public`, those never given that right by name lose it."
      : "";
  const reason = p.remove
    ? `The login and its access are removed with fixed statements, ${exec}. The app's own login is not touched.`
    : p.access === "monitor"
      ? `The login is made or updated with fixed statements, ${exec}, with LOGIN, at most 3 connections and the pg_monitor role only: it reads the database server's statistics, never the app's data.${closed} ${stdin}`
      : `The login is made or updated with fixed statements, ${exec}, ${p.access === "read-only" ? "with read-only access" : "with read and write access to all the app's data, never control of the database server"}.${closed} ${stdin}`;
  const rewrite = input.secretsChanged === true;
  const item = networkStep(
    "grant",
    title,
    { ...p, ...(rewrite ? { rewrite } : {}) },
    found[0],
    input.inPlace === true && !rewrite,
    reason,
  );
  return networkPlan(input.app, [item], found);
}

/** The Cloudflare Tunnel connector of an add-on's subdomain (`planPortainer`, `planAddon`). */
export type AddonConnector =
  | { dir: string; compose: string; tunnelId: string; needsToken: boolean }
  | { dir: string; remove: true };

/**
 * The step that runs (or removes) the Cloudflare Tunnel connector serving `whose` subdomain
 * (`Portainer's`, `Beszel's`), as `runAs` in the connector's own `dir`.
 */
function tunnelConnectorStep(
  app: string,
  runAs: RunAs,
  connector: AddonConnector,
  whose: string,
): HostStep {
  if ("remove" in connector) {
    return {
      id: "tunnel-connector",
      title: `${TITLES.removeTunnel} that served ${whose} subdomain`,
      state: "change",
      scope: "app",
      params: { remove: true, app, dir: connector.dir, runAs },
    };
  }
  return {
    id: "tunnel-connector",
    title: `Run the Cloudflare Tunnel connector for ${whose} subdomain${imageIn(connector.compose)}`,
    state: "change",
    scope: "app",
    reason: `cloudflared runs as its own Compose project ${tunnelProject(app)} and connects out to Cloudflare; no inbound port is opened. Its token is written to a file only its owner can read at apply time and is never part of this plan.`,
    params: {
      app,
      compose: connector.compose,
      tunnelId: connector.tunnelId,
      needsToken: connector.needsToken,
      dir: connector.dir,
      runAs,
    },
  };
}

/**
 * A one-step host plan that gives the app's running Cloudflare Tunnel connector its tunnel's new
 * token (feature 025, research R11: the tunnel's secret changed in place, so the tunnel and its id
 * stay): the token is written at apply (`tunnelToken`, on standard input, never part of this plan)
 * to a file only its owner reads, and the connector is recreated with it. The step is a change
 * even when the connector runs as planned (`rewrite`). On a server the user owns it runs as root in
 * the app's connector folder (`tunnelDir`); on a server OpsCrew created as the login in
 * `connector.dir`. Apply it with `applyHostPlan` like any host plan.
 */
export function planTunnelToken(options: {
  app: string;
  runAs: RunAs;
  connector: { dir?: string; compose: string; tunnelId: string };
}): HostPlan {
  const { app, runAs, connector } = options;
  const dir = connector.dir ?? tunnelDir(app);
  // The title and reason are this step's own, so the subdomain's owner is never shown.
  const step = tunnelConnectorStep(app, runAs, { ...connector, dir, needsToken: true }, "");
  const plan: HostPlan = {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    steps: [
      {
        ...step,
        title: `Give the Cloudflare Tunnel connector of "${app}" its new token${imageIn(connector.compose)}`,
        reason:
          "The tunnel's secret changed in Cloudflare, and with it its token: OpsCrew writes the new token to a file only its owner can read (supplied at apply time, never part of this plan) and recreates the connector, which reconnects in seconds. The tunnel itself stays as it is.",
        params: { ...step.params, rewrite: true },
      },
    ],
    findings: [],
  };
  // Validate now so a bad directory fails before anything is approved.
  for (const item of plan.steps) stepScripts(plan, item);
  return plan;
}

/**
 * A one-step host plan that runs the connector of the Cloudflare account the app moves to beside
 * its current one, as the Compose project `<app>-tunnel-next` in `nextTunnelDir` as root (as the
 * login in `connector.dir`, whose name ends in `-next`). Its token is supplied at apply (`tunnelToken`, on
 * standard input, never part of this plan) and written to a file only its owner reads. Up to date,
 * the step is skipped. `facts`: the server as `inspectHost` read it; refused when another OpsCrew
 * app there is named `<app>-tunnel-next`. Apply it with `applyHostPlan` like any host plan.
 */
export function planNextTunnelConnector(options: {
  facts: HostFacts;
  app: string;
  runAs: RunAs;
  connector: { dir?: string; compose: string; tunnelId: string };
}): HostPlan {
  const { app, runAs, connector } = options;
  nextProjectFree(options.facts, app);
  const dir = connector.dir ?? nextTunnelDir(app);
  const step = tunnelConnectorStep(app, runAs, { ...connector, dir, needsToken: true }, "");
  return nextConnectorPlan(app, {
    ...step,
    title: `Run the new Cloudflare account's tunnel connector of "${app}" beside the current one${imageIn(connector.compose)}`,
    reason: `cloudflared runs as its own Compose project ${tunnelProject(app)}-next in ${dir}, beside the current one, which keeps serving until the move finishes; no inbound port is opened. Its token is written to a file only its owner can read at apply time and is never part of this plan.`,
    params: { ...step.params, next: true },
  });
}

/**
 * A one-step host plan that stops and removes the connector `planNextTunnelConnector` runs and its
 * folder; the app's current connector stays. `facts` and the refusal as there. Apply it with
 * `applyHostPlan` like any host plan.
 */
export function planNextTunnelConnectorRemoval(options: {
  facts: HostFacts;
  app: string;
  runAs: RunAs;
  dir?: string;
}): HostPlan {
  const { app, runAs } = options;
  nextProjectFree(options.facts, app);
  const dir = options.dir ?? nextTunnelDir(app);
  return nextConnectorPlan(app, {
    id: "tunnel-connector",
    title: `Remove the new Cloudflare account's tunnel connector of "${app}" that ran beside the current one`,
    state: "change",
    scope: "app",
    reason: `Its Compose project ${tunnelProject(app)}-next and ${dir}; the current connector stays.`,
    params: { remove: true, next: true, app, dir, runAs },
  });
}

/** Refuses when the beside connector's Compose project is another OpsCrew app's name. */
function nextProjectFree(facts: HostFacts, app: string): void {
  const project = `${tunnelProject(app)}-next`;
  if (readableRecords(parseFacts(facts).apps).some((record) => record.app === project)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The new Cloudflare account's tunnel connector of "${app}" runs as the Compose project "${project}" beside the current one, and the OpsCrew app "${project}" on this server already has that name. Nothing was changed.`,
      {
        hint: `Give "${project}" another name (opscrew interview and opscrew provision in its project), or move it to another server, then run the command again.`,
      },
    );
  }
}

function nextConnectorPlan(app: string, step: HostStep): HostPlan {
  const plan: HostPlan = {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    steps: [step],
    findings: [],
  };
  // Validate now so a bad directory fails before anything is approved.
  stepScripts(plan, step);
  return plan;
}

/**
 * A one-step host plan that turns Portainer on or off in `dir`. On servers OpsCrew created
 * (Hetzner, DigitalOcean) it runs as the SSH login (`runAs: "login"`, the default: the deploy user
 * in its home directory), needs no root and writes no host record. On a server the user owns use
 * `runAs: "root"` with `dir` = `PORTAINER_DIR` (for example to turn it off and delete its data;
 * turning it on there is part of `planHost`). Apply it with `applyHostPlan` like any host plan.
 *
 * `connector` adds the Cloudflare Tunnel connector that serves Portainer's subdomain, run the same
 * way in its own `dir` (its token is supplied at apply as `tunnelToken`), or `{ dir, remove: true }`
 * removes one an earlier subdomain left behind. It comes before the Portainer step.
 */
export function planPortainer(options: {
  app: string;
  dir: string;
  runAs?: RunAs;
  enable?: { version: string; compose: { initial: string; final: string }; needsPassword: boolean };
  disable?: { deleteData: boolean };
  connector?: AddonConnector;
}): HostPlan {
  const { app, dir, enable, disable, connector } = options;
  const runAs = options.runAs ?? "login";
  if ((enable === undefined) === (disable === undefined)) {
    throw new OpsCrewError("INVALID_INPUT", "Turn Portainer either on or off, not both.");
  }
  const connectorStep =
    connector === undefined ? undefined : tunnelConnectorStep(app, runAs, connector, "Portainer's");
  const params: HostStep["params"] = enable
    ? {
        version: enable.version,
        dir,
        runAs,
        composeInitial: enable.compose.initial,
        composeFinal: enable.compose.final,
        needsPassword: enable.needsPassword,
      }
    : { remove: true, deleteData: disable?.deleteData === true, dir, runAs };
  const plan: HostPlan = {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    steps: [
      ...(connectorStep === undefined ? [] : [connectorStep]),
      {
        id: "portainer",
        title: enable
          ? `Run Portainer CE ${enable.version}, reachable only from the server itself (127.0.0.1:${PORTAINER_PORT})`
          : disable?.deleteData
            ? TITLES.removePortainerData
            : TITLES.removePortainer,
        state: "change",
        scope: "shared",
        params,
      },
    ],
    findings: [],
  };
  // Validate now so a bad directory or version fails before anything is approved.
  for (const item of plan.steps) stepScripts(plan, item);
  return plan;
}

/**
 * A step that removes an add-on; Beszel's history (`data/`) stays with `keepData`. `agent`: only
 * Beszel's agent ran there: it made no history, and a `data/` kept from an earlier hub mode stays.
 */
function addonRemoval(
  kind: AddonKind,
  app: string,
  runAs: RunAs,
  keepData: boolean,
  agent = false,
): HostStep {
  const dir = addonDir(kind, runAs);
  const title =
    kind === "alloy"
      ? `Remove Grafana Alloy, its buffered data and the masking file of "${app}"`
      : agent
        ? "Remove Beszel's agent"
        : keepData
          ? `Remove Beszel (its history in ${dir}/data stays)`
          : "Remove Beszel and its history";
  // The agent's removal never deletes data/: a history kept from an earlier hub mode stays.
  const keep = keepData || agent;
  return step(
    kind,
    title,
    "change",
    { remove: true, runAs, keepData: keep },
    keep
      ? `Its Compose project ${ADDON_PROJECTS[kind]}, and everything in ${dir} but data/, its secret files included.`
      : `Its Compose project ${ADDON_PROJECTS[kind]}, and ${dir} with everything in it, its secret files included.`,
  );
}

/**
 * Removes an app's part of a shared multi-app Alloy (`keepShared: true`, keeping Alloy running
 * for the remaining apps) or tears down the whole shared Alloy when this is the last app.
 */
function sharedAlloyRemoval(app: string, runAs: RunAs, keepShared: boolean): HostStep {
  const dir = addonDir("alloy", runAs);
  return step(
    "alloy",
    keepShared
      ? `Remove the Grafana Alloy configuration, credentials and masking file of "${app}" (other monitored apps keep running)`
      : `Remove shared Grafana Alloy, its buffered data and the masking file of "${app}"`,
    "change",
    { remove: true, runAs, keepData: false, shared: true, keepShared },
    keepShared
      ? `Removes conf.d/app-${app}.alloy, apps/${app}/ and /srv/apps/${app}/mask.re, validates the remaining configuration, and keeps ${ADDON_PROJECTS.alloy} running for the other apps.`
      : `No other app uses Grafana Alloy on this server, so its Compose project ${ADDON_PROJECTS.alloy} and ${dir} go with all files and credentials.`,
  );
}

/** A step that removes a repository's check key from the deploy user's authorized_keys. */
function checkKeyRemoval(runAs: RunAs, repository: string): HostStep {
  return step(
    "check-key",
    `Remove the scheduled check's key of ${repository} from the deploy user`,
    "change",
    { remove: true, runAs, repository },
    `Only its line (comment ${checkKeyComment(repository)}) goes; the deploy keys and other repositories' check keys stay.`,
  );
}

/** A step that removes an encrypted app's unlock key from the deploy user's authorized_keys. */
function unlockKeyRemoval(runAs: RunAs, repository: string, app: string): HostStep {
  return step(
    "unlock-key",
    `Remove the encryption unlock key of "${app}" (${repository}) from the deploy user`,
    "change",
    { remove: true, runAs, repository, app },
    `Only its line (comment ${unlockKeyComment(repository, app)}) goes; deploy keys, check keys and other apps' unlock keys stay.`,
    "app",
  );
}

const AddonFilesSchema = z.record(z.string(), z.string());

/** What `planAddon` turns on, by kind. */
const AddonEnableSchemas = {
  "check-key": z.strictObject({
    publicKey: PublicKeyLineSchema,
    storageRoot: StorageRootSchema.optional(),
    /** The app has a PostgreSQL standby or a scaling controller: the key's command reads them too. */
    standby: z.literal(true).optional(),
  }),
  "unlock-key": z.strictObject({ publicKey: PublicKeyLineSchema }),
  beszel: z.discriminatedUnion("mode", [
    z.strictObject({
      files: AddonFilesSchema,
      mode: z.literal("hub"),
      email: z.string(),
      hubKey: HubPublicKeySchema,
    }),
    z.strictObject({ files: AddonFilesSchema, mode: z.literal("agent") }),
  ]),
  alloy: z.strictObject({
    files: AddonFilesSchema,
    /** With destinations (feature 020): the server Alloy runs on, `app` or an extra server. */
    server: ServerNameSchema.optional(),
    /** Where it sends: each once, in `ALLOY_DESTINATIONS` order. */
    destinations: z
      .array(z.enum(ALLOY_DESTINATIONS))
      .min(1)
      .transform((list) => ALLOY_DESTINATIONS.filter((name) => list.includes(name)))
      .optional(),
    /** On Postgres's server, with monitoring: the Postgres service's name on the app's network. */
    postgresHost: ServiceNameSchema.optional(),
    /** Multi-app shared folder layout metadata on user-owned servers (feature 072). */
    shared: SharedAlloyMetaSchema.optional(),
  }),
  monitoring: z.strictObject({ files: AddonFilesSchema }),
  previews: z.strictObject({
    files: AddonFilesSchema,
    publicKey: PublicKeyLineSchema,
    valueNames: z
      .array(EnvNameSchema)
      .refine((names) => new Set(names).size === names.length, { message: "must name each once" }),
    /** Opt-in HTTP Basic Auth (`security.basicAuth`, feature 055): snippet supplied at apply. */
    basicAuth: z.boolean().optional(),
    /**
     * How the previews' wildcard certificate in `/srv/edge/tls/<app>` is managed:
     * `"origin-ca"` (default, Cloudflare Origin CA supplied via `previewTls` on stdin) or
     * `"dnssrv-acme"` (Let's Encrypt wildcard managed by root `dnssrv-acme-tls`, #203).
     */
    tlsMode: z.enum(["origin-ca", "dnssrv-acme"]).optional(),
  }),
} as const;

/**
 * The kinds `planAddon` plans: the check's key, an encrypted app's unlock key (ADR 0044),
 * the monitoring add-ons and stack, and a preview environment's recipe.
 */
export type AddonPlanKind = "check-key" | "unlock-key" | "previews" | AddonKind;

/** What `planAddon` turns on for each kind. */
export type AddonEnable<K extends AddonPlanKind> = z.input<(typeof AddonEnableSchemas)[K]>;

/**
 * A one-step host plan that turns an add-on on (`enable`) or off (`disable`), the step's undo:
 *
 * - `check-key`: the scheduled check's public key of `repository` (`owner/repo`) in the deploy
 *   user's authorized_keys, as `checkKeyLine` writes it (`restrict,command="<CHECK_KEY_COMMAND>"
 *   <key> opscrew-check:<owner>/<repo>`; the line with that exact comment, an older command's
 *   included, is replaced); off, only that line goes. Other
 *   repositories' check keys stay. The plan shows the key's fingerprint.
 * - `unlock-key` (feature 081, ADR 0044): the scheduled unlock key of `app` in `repository`
 *   (`owner/repo`) in the deploy user's authorized_keys, as `unlockKeyLine` writes it
 *   (`restrict,command="sudo -n /usr/local/sbin/opscrew-unlock <app> check" <key>
 *   opscrew-unlock:<owner>/<repo>:<app>`). Off, only that line goes. Shows the key's fingerprint
 *   and bounds (app, source `check`, unlock script SHA-256).
 * - `beszel` (`mode` hub, with the dashboard user's `email` and the hub's public key `hubKey`,
 *   the agent's `KEY`; or agent) and `alloy`: the files
 *   `renderAddon` rendered, by name (`compose.yaml`, `Caddyfile`, `config.yml` or
 *   `config.alloy`), each within the Compose text cap (16 KiB), written to the add-on's folder
 *   (`addonDir`) with its secrets (supplied at apply, never part of the plan), then started. Off,
 *   everything of it goes, except Beszel's history with `keepData`; without it the plan has
 *   `deleteData` (a destroying plan: approve it with allowDestroy and the typed app name), unless
 *   only Beszel's agent ran there (`disable.mode: "agent"`), which keeps no history. The hub
 *   makes its dashboard's user and superuser from `hub.env` at its first start only, so in a
 *   rotation (`secretsChanged`) a password other than `hub.env`'s is first set in the running hub
 *   through its API on the server's loopback, with `curl` reading every value from its stdin
 *   (feature 025).
 * - `alloy` on any server of the app (feature 020): also its `server` and `destinations`
 *   (`grafanaCloud`, `monitoring`), with the Grafana Cloud token only for Grafana Cloud, and on
 *   Postgres's server `postgresHost`, the Postgres service's name: the step writes the monitoring
 *   login's whole data source from `monitoringPostgresPassword`. Without them, feature 017's step.
 * - `monitoring` (feature 020): the stack's files as `renderMonitoringStack` renders them, by
 *   path in its folder (`grafana/dashboards/servers.json`), each within 256 KiB, with Grafana's
 *   admin password supplied at apply as `grafanaAdminPassword`. It runs as root on every server
 *   (through Docker on one OpsCrew created: apply with `rootImage`), for the password file.
 *   Grafana reads that file when it first makes its admin only, so in a rotation (`secretsChanged`)
 *   a password other than the file's is first set in the running Grafana through its CLI in its
 *   container, on stdin, then written to the file (feature 025). Off,
 *   its containers and folder go; its Docker volumes only with `disable.removeData`, which makes
 *   the plan `deleteData`.
 * - `previews` (feature 022): a preview environment's recipe for `app` (its own app name), the
 *   standing approval CI acts under. Its `files` as `renderPreviewRecipe` renders them, by path in
 *   `/srv/apps/<app>` (`bin/opscrew-preview`, `template/compose.yaml`), each within 64 KiB, and
 *   `values.env` from the preview values supplied at apply as `previewValues` (the plan lists only
 *   their `valueNames`); the previews' Cloudflare Origin CA certificate and key supplied at apply
 *   as `previewTls`, in `/srv/edge/tls/<app>` (`origin.pem` 0644, `origin.key` 0600; the plan
 *   says only that it is installed); the preview key `publicKey` of `repository` as
 *   `previewKeyLine` (the app's lines, by its forced command or the comment, replaced); and the
 *   deploy user's cron line for idle previews
 *   (`previewCronLine`), with cron installed first on a server the user owns. With `facts`, it is
 *   refused while they show another app on the server, and it is in place when they show all of
 *   it as planned, unless `secretsChanged` (the values or the certificate changed); `shares`
 *   names the one app whose server the user chose to share with previews, allowed beside them. Off (`facts`
 *   needed), the key line goes, then the cron line, then each preview the facts list through
 *   `opscrew-preview down <n>`, then the folder and the certificate's. Either way the plan is
 *   `deleteData`: previews end with their data.
 *
 * `runAs: "login"` on a server OpsCrew created (the deploy user, no root, no host record, except
 * for `monitoring`); `"root"` on a server the user owns. `facts` (from `inspectHost`) name the app
 * that turned each add-on on, needed with `"root"` and for `monitoring`: planning it for another
 * app is refused, naming that app; only turning it off is allowed once that app is no longer set
 * up on the server (never for `monitoring`, whose server may set up no app: only the app named in
 * the record changes it, so plan it with that app's name). Apply it with `applyHostPlan` like any
 * host plan.
 *
 * With `facts`, turning on the monitoring stack or Alloy with destinations is in place when they
 * show it running as planned (its files, Alloy's destinations and Postgres host, its containers),
 * unless `secretsChanged`; every other add-on step is planned as a change, which its check on the
 * server skips when it is in place.
 *
 * `connector` adds the Cloudflare Tunnel connector that serves Beszel's dashboard at its subdomain
 * on a server OpsCrew created, as `planPortainer`'s does (its token supplied at apply as
 * `tunnelToken`), or `{ dir, remove: true }` removes it. It comes before the add-on's step.
 */
export function planAddon<K extends AddonPlanKind>(
  kind: K,
  options: {
    app: string;
    runAs: RunAs;
    facts?: HostFacts;
    /** `check-key` and `previews` only: the project's GitHub repository, `owner/repo`. */
    repository?: string;
    enable?: AddonEnable<K>;
    disable?: { keepData?: boolean; mode?: "hub" | "agent"; removeData?: boolean };
    connector?: AddonConnector;
    /**
     * Beszel's, Alloy's, the monitoring stack's or the previews': a secret the step writes is new
     * on this computer (a rotated token, a new password of the monitoring login, Grafana's or
     * Beszel's rotated values, changed preview values or a new certificate of the previews). The
     * step is
     * a change with the `rewrite` parameter, even when the facts show it running as planned, and
     * its check never skips it.
     */
    secretsChanged?: boolean;
    /**
     * `previews` only: the app of the environment whose server the user chose to share with
     * previews (`shop-dev`), which the facts may show beside the previews; never another.
     */
    shares?: string;
  },
): HostPlan {
  const { app, runAs, enable, disable, connector } = options;
  if ((enable === undefined) === (disable === undefined)) {
    throw new OpsCrewError("INVALID_INPUT", "Turn the add-on either on or off, not both.");
  }
  if (connector !== undefined && kind !== "beszel") {
    throw new OpsCrewError("INVALID_INPUT", "Only Beszel's dashboard has a tunnel connector.");
  }
  const repository =
    kind === "check-key" || kind === "unlock-key" || kind === "previews"
      ? parseInput(
          RepositoryNameSchema,
          options.repository,
          "The project's repository is not valid",
          "Check that the project's origin remote is its GitHub repository, then try again.",
        )
      : "";
  requireAppName(app);
  if (options.shares !== undefined) {
    if (kind !== "previews") {
      throw new OpsCrewError("INVALID_INPUT", "Only previews share another app's server.");
    }
    requireAppName(options.shares);
  }
  const facts = options.facts === undefined ? undefined : parseFacts(options.facts);
  if (kind === "unlock-key" && facts !== undefined) {
    const listed = [
      ...new Set([...(facts.record?.apps ?? []), ...(facts.apps ?? []).map((entry) => entry.name)]),
    ].sort();
    if (listed.length > 0 && !listed.includes(app)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `This server belongs to ${listText(listed.map((name) => `"${name}"`))}, not "${app}", so OpsCrew will not manage an unlock key for "${app}" here.`,
        { hint: "Run this against the server where the app is deployed." },
      );
    }
  }
  // The monitoring stack runs as root everywhere, so the host record names its owner everywhere.
  if (
    kind !== "check-key" &&
    kind !== "unlock-key" &&
    kind !== "previews" &&
    (runAs === "root" || kind === "monitoring")
  ) {
    if (facts === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "Planning an add-on on your server needs its inspected facts.",
      );
    }
    const record = facts.record;
    if (kind === "alloy") {
      const owners = alloyOwners(record?.addons);
      const others = owners.filter((o) => o !== app);
      if ((enable as { shared?: SharedAlloyMeta } | undefined)?.shared !== undefined) {
        if (others.length > 0 && facts.alloy?.shared !== true) {
          const active = others.find((o) => !ownerGone("alloy", o, record?.apps ?? []));
          if (active !== undefined) throw alloyLegacyBlocked(active);
          throw addonTaken("alloy", others[0] as string, true);
        }
      } else if (disable !== undefined && facts.alloy?.shared === true) {
        // Shared Alloy allows any participating app to remove its own part (or clean up gone owners).
      } else if (others.length > 0) {
        const owner = others[0] as string;
        const gone = others.every((o) => ownerGone("alloy", o, record?.apps ?? []));
        if (!gone || disable === undefined) throw addonTaken("alloy", owner, gone);
      }
    } else {
      const owner = record?.addons?.[kind as Exclude<AddonKind, "alloy">];
      if (owner !== undefined && owner !== app) {
        const gone = ownerGone(kind as AddonKind, owner, record?.apps ?? []);
        if (!gone || disable === undefined) throw addonTaken(kind as AddonKind, owner, gone);
      }
    }
  }
  const keepData = disable?.keepData === true;
  if (keepData && kind !== "beszel") {
    throw new OpsCrewError("INVALID_INPUT", "Only Beszel keeps data when it is turned off.");
  }
  if (disable?.removeData === true && kind !== "monitoring") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Only the monitoring stack's data is removed on its own when it is turned off.",
    );
  }
  if (kind === "previews") {
    return previewsPlan(app, runAs, repository, facts, {
      enable,
      off: disable !== undefined,
      secretsChanged: options.secretsChanged === true,
      ...(options.shares !== undefined ? { shares: options.shares } : {}),
    });
  }
  let item: HostStep;
  if (disable !== undefined) {
    if (kind === "alloy" && facts?.alloy?.shared === true) {
      const owners = alloyOwners(facts.record?.addons);
      const sharedApps = Object.keys(facts.alloy.apps ?? {});
      const remaining = [...new Set([...owners, ...sharedApps])].filter((o) => o !== app);
      item = sharedAlloyRemoval(app, runAs, remaining.length > 0);
    } else {
      item =
        kind === "check-key"
          ? checkKeyRemoval(runAs, repository)
          : kind === "unlock-key"
            ? unlockKeyRemoval(runAs, repository, app)
            : kind === "monitoring"
              ? monitoringRemoval(runAs, disable.removeData === true)
              : addonRemoval(kind as AddonKind, app, runAs, keepData, disable.mode === "agent");
    }
  } else {
    const settings = parseInput(
      AddonEnableSchemas[kind] as z.ZodType<AddonSettings>,
      enable,
      "The add-on's settings are not valid",
      "Make the plan again with OpsCrew; if this keeps happening, report it.",
    );
    item = addonStep(kind, app, runAs, repository, settings);
    if (options.secretsChanged === true) {
      if (kind === "alloy" || kind === "beszel" || kind === "monitoring") {
        item = { ...item, params: { ...item.params, rewrite: true } };
      }
    } else if (facts !== undefined && runsAsPlanned(kind, app, facts, settings)) {
      item = { ...item, state: "in-place", reason: "Already set." };
    }
  }
  const plan: HostPlan = {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    steps: [
      ...(connector === undefined ? [] : [tunnelConnectorStep(app, runAs, connector, "Beszel's")]),
      item,
    ],
    findings: [],
    ...((kind === "beszel" &&
      disable !== undefined &&
      disable.keepData !== true &&
      disable.mode !== "agent") ||
    (kind === "monitoring" && disable?.removeData === true)
      ? { deleteData: true }
      : {}),
  };
  // Validate now so bad files or settings fail before anything is approved.
  for (const step of plan.steps) stepScripts(plan, step);
  return plan;
}

/**
 * A one-step host plan for the uptime report of one environment on this server (feature 046,
 * User Story 4), from the server's `facts` (`inspectUptimeReport`):
 *
 * - `enable`: the `uptime-report` step installs or replaces the environment's instance (its
 *   config and its key file, 0600 root) and, unless a newer version is there, the shared script
 *   and template units, with `curl` and `openssl` when the server lacks them. The plan names the
 *   report key by its SHA-256 only (`enable.keySha256`); the key itself is supplied at apply as
 *   `ApplySecrets.uptimeReportKey` and reaches the server on standard input. In place when the
 *   facts show all of it as planned. An instance of the same app for another entry (the
 *   repository had another owner or name) goes in a second step.
 * - `disable`: the removal of the app's instance (its timer, config, key and state), the entry's or
 *   one for the repository's earlier address, and of the script and units when no other app's is
 *   left; in place when the facts show none.
 *
 * The step runs as root everywhere: on a server OpsCrew created, through Docker (apply with
 * `rootImage`). Apply it with `applyHostPlan` like any host plan.
 */
export function planUptimeReport(options: {
  app: string;
  facts: UptimeReportFacts;
  enable?: z.input<typeof DesiredUptimeReportSchema>;
  disable?: { entry: string };
  /** `enable`'s entry as the plan's words name it (default: as it is). */
  name?: string;
}): HostPlan {
  const { app, enable, disable } = options;
  if ((enable === undefined) === (disable === undefined)) {
    throw new OpsCrewError("INVALID_INPUT", "Turn the uptime report either on or off, not both.");
  }
  requireAppName(app);
  const facts = parseInput(
    UptimeReportFactsSchema,
    options.facts,
    "The uptime report's facts are not valid",
    "Inspect the server again with OpsCrew before planning.",
  );
  let item: HostStep;
  let former: string[] = [];
  if (enable !== undefined) {
    const report = parseInput(
      DesiredUptimeReportSchema,
      enable,
      "The uptime report's settings are not valid",
      "Make the plan again with OpsCrew; if this keeps happening, report it.",
    );
    item = uptimeReportStep(facts, app, report, options.name);
    former = facts.instances
      .filter((found) => found.app === app && found.instance !== uptimeReportInstance(report.entry))
      .map((found) => found.instance);
  } else {
    const entry = parseInput(
      DesiredUptimeReportSchema.shape.entry,
      disable?.entry,
      "The uptime entry is not valid",
      "Make the plan again with OpsCrew; if this keeps happening, report it.",
    );
    const instance = uptimeReportInstance(entry);
    const own = facts.instances.filter((found) => found.app === app).map((found) => found.instance);
    item =
      own.length > 0
        ? uptimeReportRemoval(
            own,
            own.length === facts.instances.length,
            "app",
            !own.includes(instance),
          )
        : {
            ...uptimeReportRemoval([instance], facts.instances.length === 0, "app"),
            state: "in-place",
            reason: "Not on this server.",
          };
  }
  const plan: HostPlan = {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    steps: [item, ...(former.length > 0 ? [uptimeReportRemoval(former, false, "app", true)] : [])],
    findings: [],
  };
  // Validate now so bad settings fail before anything is approved.
  for (const step of plan.steps) stepScripts(plan, step);
  return plan;
}

/**
 * `planAddon("previews")` (see there): the one-step plan that installs a preview environment's
 * recipe, key and cleanup (`enable`), or removes them with every preview (`off`). It always
 * deletes data.
 */
function previewsPlan(
  app: string,
  runAs: RunAs,
  repository: string,
  facts: HostFacts | undefined,
  options: { enable: unknown; off: boolean; secretsChanged: boolean; shares?: string },
): HostPlan {
  const dir = appDirs(app).app;
  const tlsDir = `${EDGE_DIR}/tls/${app}`;
  const command = previewCommand(app);
  const comment = previewKeyComment(repository, app);
  const recipe = facts?.previews.find((item) => item.app === app);
  // The app's preview key lines: by their forced command (whatever the repository is called now),
  // or by the comment. In OpsCrew's form they are `previewKeys`; any other is among `keys`.
  const ours = (line: string) =>
    line.includes(`command="${command}"`) || line.endsWith(` ${comment}`);
  const keys = (facts?.deployUser?.previewKeys ?? []).filter(ours);
  const broken = (facts?.deployUser?.keys ?? []).filter(ours);
  let item: HostStep;
  if (options.off) {
    if (facts === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "Removing previews needs the server's inspected facts, which list the previews.",
      );
    }
    const numbers = recipe?.numbers ?? [];
    const previews = numbers.length === 0 ? "" : ` (${listText(numbers.map((n) => `pr-${n}`))})`;
    item = step(
      "previews",
      `Remove the previews of "${app}"${previews} with their data, their recipe, values and certificate, the preview key of ${repository} and the hourly cleanup`,
      "change",
      { remove: true, runAs, repository, numbers: numbers.join(" ") },
      `The app's preview key lines (forced command ${command}, or comment ${comment}) go first, so no new preview starts, then the cleanup's cron line; a preview this plan does not list stops it there; then each listed preview goes through "${command} down <n>", then ${dir} with everything in it, and the previews' certificate in ${tlsDir}.`,
      "app",
    );
    if (recipe === undefined && keys.length === 0 && broken.length === 0) {
      item = { ...item, state: "in-place", reason: "Already removed." };
    }
  } else {
    const settings = parseInput(
      AddonEnableSchemas.previews,
      options.enable,
      "The previews' settings are not valid",
      "Make the plan again with OpsCrew; if this keeps happening, report it.",
    );
    if (facts !== undefined) refuseOtherApps(facts, app, options.shares);
    const publicKey = keyId(settings.publicKey);
    const cron = previewCronLine(app);
    const names = settings.valueNames.length === 0 ? "none" : listText(settings.valueNames);
    const dnssrvAcme = settings.tlsMode === "dnssrv-acme";
    // On a server the user owns, the `ipv6-forwarding` step asks for it first.
    const ipv6 = runAs === "login" ? ` ${DOCKER_IPV6_TEXT}` : "";
    item = step(
      "previews",
      dnssrvAcme
        ? `Let pull requests of ${repository} run previews of "${app}" on this server: the recipe in ${dir}, using the wildcard Let's Encrypt certificate in ${tlsDir}, a key (${keyFingerprint(publicKey)}) that can run only ${command}, and an hourly cleanup of idle previews`
        : `Let pull requests of ${repository} run previews of "${app}" on this server: the recipe in ${dir}, the previews' Cloudflare Origin CA certificate in ${tlsDir}, a key (${keyFingerprint(publicKey)}) that can run only ${command}, and an hourly cleanup of idle previews`,
      "change",
      {
        runAs,
        repository,
        publicKey,
        valueNames: settings.valueNames.join(" "),
        ...(settings.basicAuth === true ? { basicAuth: true } : {}),
        ...(dnssrvAcme ? { tlsMode: "dnssrv-acme" } : {}),
        ...Object.fromEntries(
          Object.entries(settings.files).map(([path, text]) => [
            `${ADDON_FILE_PARAM}${path}`,
            text,
          ]),
        ),
      },
      dnssrvAcme
        ? `The recipe's files go to ${dir}, and the preview values (${names}) to its values.env, which only the deploy user can read (supplied at apply time, never part of this plan). The wildcard Let's Encrypt certificate in ${tlsDir}/origin.pem and ${tlsDir}/origin.key is issued and renewed by the root-owned OpsCrew Managed DNS ACME DNS-01 timer. The key's line in the deploy user's authorized_keys is restricted: no terminal and no forwarding, and whatever it asks, the server runs only ${command}, which creates, updates and deletes previews within the recipe's bounds; the app's other preview key lines (that command, or the comment ${comment}) are replaced. The deploy user's crontab runs "${command} gc" at minute ${cron.split(" ")[0]} of every hour${runAs === "root" ? ", with cron installed first when it is missing" : ""}. Each preview's data is deleted when it ends.${ipv6}`
        : `The recipe's files go to ${dir}, and the preview values (${names}) to its values.env, which only the deploy user can read; the certificate goes to ${tlsDir}/origin.pem and its private key to origin.key, which only the deploy user can read; the values, the certificate and its key are supplied at apply time, never part of this plan. The key's line in the deploy user's authorized_keys is restricted: no terminal and no forwarding, and whatever it asks, the server runs only ${command}, which creates, updates and deletes previews within the recipe's bounds; the app's other preview key lines (that command, or the comment ${comment}) are replaced. The deploy user's crontab runs "${command} gc" at minute ${cron.split(" ")[0]} of every hour${runAs === "root" ? ", with cron installed first when it is missing" : ""}. Each preview's data is deleted when it ends.${ipv6}`,
      "app",
    );
    if (options.secretsChanged) {
      item = { ...item, params: { ...item.params, rewrite: true } };
    } else if (
      recipe?.values === true &&
      recipe.tls &&
      sameFiles(recipe.files, settings.files) &&
      keys.length === 1 &&
      keys[0] === previewKeyLine(publicKey, repository, app) &&
      broken.length === 0 &&
      sameList(recipe.cron, [cron])
    ) {
      item = { ...item, state: "in-place", reason: "Already set." };
    }
  }
  const plan: HostPlan = {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    steps: [item],
    findings: [],
    deleteData: true,
  };
  // Validate now so bad files or settings fail before anything is approved.
  stepScripts(plan, item);
  return plan;
}

/**
 * Refuses a preview environment on a server that `facts` show holds another app (its record, its
 * folders in /srv/apps or /srv/data, or its runner): pull requests' code runs on a preview server.
 * `app` and its previews (`<app>-pr-<n>`) are its own; `shares` is the app whose server the
 * user chose to share with previews.
 */
function refuseOtherApps(facts: HostFacts, app: string, shares?: string): void {
  const own = new RegExp(`^${app}(-pr-[1-9][0-9]{0,5})?$`);
  const folders = facts.dirs.flatMap((dir) => {
    const parent = dir.path.slice(0, dir.path.lastIndexOf("/"));
    return dir.kind !== "absent" && (parent === APPS_DIR || parent === DATA_DIR)
      ? [dir.path.slice(parent.length + 1)]
      : [];
  });
  const others = [
    ...new Set([
      ...otherActiveApps(facts.apps, app).map((record) => record.app),
      ...folders,
      ...facts.runners.map((runner) => runner.app),
    ]),
  ]
    .filter((name) => !own.test(name) && name !== shares)
    .sort();
  if (others.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This server also holds ${listText(others.map((name) => `"${name}"`))}, and a preview server runs nothing but its previews (pull requests' code runs there), so OpsCrew does not set previews up on it.`,
      { hint: "Give the preview environment a server of its own, then run this command again." },
    );
  }
}

/** Any kind's validated settings. */
type AddonSettings =
  | { publicKey: string; storageRoot?: string; standby?: true }
  | {
      files: Record<string, string>;
      mode?: "hub" | "agent";
      email?: string;
      hubKey?: string;
      server?: string;
      destinations?: AlloyDestination[];
      postgresHost?: string;
      shared?: SharedAlloyMeta;
    };

/** True when `found` holds exactly the hashes of `planned`. */
function sameFiles(found: Record<string, string>, planned: Record<string, string>): boolean {
  const hashes = Object.entries(planned).map(([name, text]) => [name, sha256Hex(text)]);
  return canonicalJson(found) === canonicalJson(Object.fromEntries(hashes));
}

/** True when the Compose project has containers and every one of them runs. */
function allRunning(containers: readonly { running: boolean }[]): boolean {
  return containers.length > 0 && containers.every((container) => container.running);
}

/**
 * True when inspection (`facts`) shows the monitoring stack or Alloy with destinations (feature
 * 020) already running as `settings` plan it, as their steps' checks compare: the stack's files
 * and its password file, Alloy's files, destinations and Postgres host, and every container of
 * the Compose project running. Other add-ons are always planned as a change.
 */
function runsAsPlanned(
  kind: AddonPlanKind,
  app: string,
  facts: HostFacts,
  settings: AddonSettings,
): boolean {
  if (!("files" in settings)) return false;
  if (kind === "monitoring") {
    const stack = facts.monitoring;
    return (
      stack?.credential === true &&
      sameFiles(stack.files, settings.files) &&
      allRunning(stack.containers)
    );
  }
  const alloy = facts.alloy;
  if (kind !== "alloy" || alloy === undefined) return false;
  if (settings.shared !== undefined) {
    if (alloy.shared !== true) return false;
    const appFact = alloy.apps?.[app];
    if (appFact === undefined) return false;
    const wantedDest = settings.destinations ?? ["grafanaCloud"];
    const appConfName = `app-${app}.alloy`;
    const appConf = settings.files[appConfName];
    const serverCfg = settings.files[ALLOY_SERVER_CONFIG];
    const caddyfile = settings.files.Caddyfile;
    const composeTmpl = settings.files[ALLOY_COMPOSE_TEMPLATE_FILE];
    if (
      appConf === undefined ||
      serverCfg === undefined ||
      caddyfile === undefined ||
      composeTmpl === undefined
    ) {
      return false;
    }
    const needsEnv = needsEnvOf(settings.shared);
    const sv = alloy.sharedVersion ?? 0;
    const sharedOk =
      sv === settings.shared.version &&
      alloy.files[ALLOY_SERVER_CONFIG] === sha256Hex(serverCfg) &&
      alloy.files.Caddyfile === sha256Hex(caddyfile) &&
      alloy.files[ALLOY_COMPOSE_TEMPLATE_FILE] === sha256Hex(composeTmpl);
    return (
      sharedOk &&
      sameList(appFact.destinations, wantedDest) &&
      appFact.files[appConfName] === sha256Hex(appConf) &&
      appFact.files[ALLOY_NEEDS_FILE] === sha256Hex(needsEnv) &&
      appFact.postgresHost === settings.postgresHost &&
      allRunning(facts.containers.filter((c) => c.project === ADDON_PROJECTS.alloy))
    );
  }
  if (settings.destinations === undefined) return false;
  return (
    sameList(alloy.destinations, settings.destinations) &&
    sameFiles(alloy.files, settings.files) &&
    alloy.postgresHost === settings.postgresHost &&
    allRunning(facts.containers.filter((c) => c.project === ADDON_PROJECTS.alloy))
  );
}

/** The monitoring stack's step: its files by path in its folder, as root (see `planAddon`). */
function monitoringStep(runAs: RunAs, files: HostStep["params"]): HostStep {
  return step(
    "monitoring",
    "Run the monitoring stack: Prometheus, Loki and Grafana, behind a front that takes only the servers' pushes",
    "change",
    { runAs, ...files },
    `It runs as its own Compose project ${ADDON_PROJECTS.monitoring} in ${addonDir("monitoring", runAs)}, each service as its image's own user, and keeps the figures and logs in the project's Docker volumes. Grafana's admin password is written at apply time to a file only root and Grafana can read, never part of this plan.`,
  );
}

/**
 * The step that removes the monitoring stack: its containers and folder, and its Docker volumes
 * only with `removeData` (the plan then deletes data).
 */
function monitoringRemoval(runAs: RunAs, removeData: boolean): HostStep {
  return step(
    "monitoring",
    removeData
      ? "Remove the monitoring stack and its data: the figures, the logs and Grafana's own"
      : "Remove the monitoring stack (its data stays in its Docker volumes)",
    "change",
    { remove: true, runAs, removeData },
    `Its Compose project ${ADDON_PROJECTS.monitoring}, and ${addonDir("monitoring", runAs)} with everything in it, Grafana's password file included.${removeData ? " Its Docker volumes go too, so the figures and logs it kept cannot be brought back." : ""}`,
  );
}

/**
 * The title and the secrets' sentence of Alloy with destinations (feature 020): what it sends
 * from the server, where, and which secrets it writes.
 */
function alloyText(
  app: string,
  server: string,
  destinations: readonly AlloyDestination[],
  postgresHost: string | undefined,
): { title: string; secrets: string } {
  const cloud = destinations.includes("grafanaCloud");
  const to = listText([
    ...(destinations.includes("monitoring") ? ["OpsCrew's monitoring"] : []),
    ...(cloud ? ["your Grafana Cloud stack"] : []),
  ]);
  const postgres = postgresHost === undefined ? "" : ` and Postgres's (${postgresHost})`;
  const secrets = [
    ...(cloud ? ["its Grafana Cloud token"] : []),
    ...(postgresHost === undefined
      ? []
      : ["the monitoring login's password to Postgres, inside its data source,"]),
  ];
  return {
    title: `Run Grafana Alloy as the deploy user on the server "${server}", sending its figures${postgres}, and the logs of "${app}" (masked), to ${to}`,
    secrets:
      secrets.length === 0
        ? "It needs no secret."
        : `${upperFirst(listText(secrets))} ${secrets.length > 1 ? "are" : "is"} written at apply time to files only the deploy user can read, never part of this plan.`,
  };
}

/** The step that turns an add-on on, from its validated settings. */
function addonStep(
  kind: AddonPlanKind,
  app: string,
  runAs: RunAs,
  repository: string,
  enable: AddonSettings,
): HostStep {
  if ("publicKey" in enable) {
    if (kind === "unlock-key") {
      const scriptSha = unlockScriptSha256();
      return step(
        "unlock-key",
        `Let the scheduled check of ${repository} unlock "${app}"'s encrypted data with its own key (${keyFingerprint(enable.publicKey)}), bound to ${unlockKeyCommand(app)}`,
        "change",
        {
          publicKey: keyId(enable.publicKey),
          repository,
          app,
          runAs,
          unlockScriptSha256: scriptSha,
        },
        `Its line in the deploy user's authorized_keys is restricted (no terminal, no forwarding, SSH_ORIGINAL_COMMAND ignored) and runs only "${unlockKeyCommand(app)}" (app "${app}", source "check", unlock script SHA-256 ${scriptSha}). A line with its comment (${unlockKeyComment(repository, app)}) is replaced; deploy keys, check keys and other apps' unlock keys stay.`,
        "app",
      );
    }
    const storageRoot =
      ("storageRoot" in enable ? enable.storageRoot : undefined) ?? "/srv/storage";
    return step(
      "check-key",
      `Let the scheduled check of ${repository} read this server's disk usage and every app's scheduled snapshot results on it with its own key (${keyFingerprint(enable.publicKey)}), which can run only OpsCrew's fixed command`,
      "change",
      {
        publicKey: keyId(enable.publicKey),
        repository,
        runAs,
        ...(enable.storageRoot === undefined ? {} : { storageRoot: enable.storageRoot }),
        ...(enable.standby === undefined ? {} : { standby: true }),
      },
      `Its line in the deploy user's authorized_keys is restricted: no terminal and no forwarding, and whatever it asks, the server runs only OpsCrew's fixed command, which reads the disk usage (df -P -B1 / and, when present, ${storageRoot}) and, for each app with a scheduled snapshot's log, when it was last written, its last snapshot id, how many lines follow it and whether a snapshot is being taken, never the log's text.${enable.standby === undefined ? "" : " It also asks each PostgreSQL primary with a standby, with fixed read-only statements in its container, whether the standby is connected and how its replication slot is, and reads when each scaling controller last ran and why it waited; it reads none of the app's data."} A line with its comment (${checkKeyComment(repository)}) is replaced; the other keys stay.`,
    );
  }
  const addon = kind as AddonKind;
  const dir = addonDir(addon, runAs);
  const files = Object.fromEntries(
    Object.entries(enable.files).map(([name, content]) => [`${ADDON_FILE_PARAM}${name}`, content]),
  );
  if (addon === "monitoring") return monitoringStep(runAs, files);
  const { destinations } = enable;
  const params: HostStep["params"] = {
    runAs,
    ...(enable.mode === undefined ? {} : { mode: enable.mode }),
    ...(enable.email === undefined ? {} : { email: enable.email }),
    ...(enable.hubKey === undefined ? {} : { hubKey: enable.hubKey }),
    ...(enable.server === undefined ? {} : { server: enable.server }),
    ...(destinations === undefined ? {} : { destinations: destinations.join(" ") }),
    ...(enable.postgresHost === undefined ? {} : { postgresHost: enable.postgresHost }),
    ...(enable.shared === undefined
      ? {}
      : {
          shared: true,
          sharedVersion: enable.shared.version,
          alloyVersion: enable.shared.alloyVersion,
          alloyImage: enable.shared.image,
          proxyImage: enable.shared.proxyImage,
          alloyMb: enable.shared.alloyMb,
          proxyMb: enable.shared.proxyMb,
          networks: enable.shared.networks.join(" "),
        }),
    ...files,
  };
  const sending =
    addon === "alloy" && destinations !== undefined
      ? alloyText(app, enable.server ?? "", destinations, enable.postgresHost)
      : undefined;
  const secrets =
    addon === "alloy"
      ? "Its Grafana Cloud token is"
      : enable.mode === "hub"
        ? "Its dashboard password, agent token and hub key are"
        : "Its agent token is";
  const title =
    addon === "alloy"
      ? `Run Grafana Alloy as the deploy user, sending the logs of "${app}" (masked) and the server's metrics to your Grafana Cloud stack`
      : enable.mode === "hub"
        ? "Run Beszel (its dashboard and agent) as the deploy user, the dashboard on 127.0.0.1:8090 on the server"
        : "Run Beszel's agent as the deploy user, connected out to your Beszel hub";
  return step(
    addon,
    sending?.title ?? title,
    "change",
    params,
    `${ADDON_NAMES[addon].runs} runs as its own Compose project ${ADDON_PROJECTS[addon]} in ${dir}, and reads Docker only through OpsCrew's read-only proxy. ${sending?.secrets ?? `${secrets} written at apply time to files only the deploy user can read, never part of this plan.`}`,
  );
}

/**
 * The deploy login's host plan on a server OpsCrew created (Hetzner, DigitalOcean, Contabo), from
 * `inspectRunners`: the `drills` and `github-runner` steps, run as the login (the deploy user, who
 * has no root there: the server's first boot installed the runner's system libraries, made
 * `/srv/runners` deploy's and lets deploy's services run without a login). The runner is
 * installed, or installed again, when `runner` is given, and removed when it is not and the app
 * has one. The scheduled restore drills are installed with `drills`, as on a server the user
 * owns, and removed without when the server has them; `drillImage` is the pinned image their
 * removal deletes the copy's data in (`IMAGES.busybox.ref`, which a drill uses itself). A plan
 * with the drills step as a change deletes data. Otherwise the plan has no step. It needs no root
 * and writes no host record. Apply it with `applyHostPlan` like any host plan.
 */
export function planRunner(
  facts: RunnerFacts,
  input: {
    app: string;
    runner?: AnyRunner;
    sops?: DesiredRunnerKey;
    drills?: DesiredDrills;
    drillsStorageRoot?: string;
    drillImage: string;
    /** As `DesiredHost.keepsRunner`: no step for the runner the app has there. */
    keepsRunner?: boolean;
  },
): HostPlan {
  const f = RunnerFactsSchema.safeParse(facts);
  const app = AppNameSchema.safeParse(input.app);
  const runner = input.runner === undefined ? undefined : AnyRunnerSchema.safeParse(input.runner);
  const sops = input.sops === undefined ? undefined : DesiredRunnerKeySchema.safeParse(input.sops);
  const drills =
    input.drills === undefined ? undefined : DesiredDrillsSchema.safeParse(input.drills);
  const storageRootValid =
    input.drillsStorageRoot === undefined ||
    (/^\/[a-zA-Z0-9._/-]+$/.test(input.drillsStorageRoot) &&
      !input.drillsStorageRoot.split("/").includes(".."));
  if (
    !f.success ||
    !app.success ||
    runner?.success === false ||
    sops?.success === false ||
    drills?.success === false ||
    !storageRootValid ||
    !PINNED_IMAGE_RE.test(input.drillImage)
  ) {
    throw new OpsCrewError("INVALID_INPUT", "The runner's plan input is not valid.", {
      hint: "Inspect the server again with OpsCrew before planning.",
    });
  }
  const runnerInstall = runnerStep(f.data, app.data, runner?.data, "login");
  const sopsStep = runnerSopsStep(f.data, app.data, sops?.data, "login");
  const steps = [
    drillsFor(
      f.data.drills,
      app.data,
      drills?.data,
      { image: input.drillImage },
      input.drillsStorageRoot,
    ),
    // When removing both runner and sops, remove sops first so it can emit the removed recipient before rm -rf.
    ...(runner?.data !== undefined
      ? [runnerInstall, sopsStep]
      : input.keepsRunner === true
        ? []
        : [sopsStep, runnerInstall]),
  ].filter((item): item is HostStep => item !== undefined);
  const plan: HostPlan = {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: app.data,
    steps,
    findings: [],
    // Scheduled drills delete their copy's data each run, and their removal a kept copy.
    ...(steps.some((item) => item.id === "drills" && item.state === "change")
      ? { deleteData: true }
      : {}),
  };
  // The changes' scripts, as the apply builds them: bad parameters fail here, before any approval.
  for (const each of plan.steps) if (each.state === "change") stepScripts(plan, each);
  return plan;
}

/**
 * The host plan of a runner machine: a machine the user owns, reached over SSH with sudo like a
 * server of theirs, that serves only as the GitHub Actions runner of the project's environments.
 * It holds Docker (the deploy job's edge check and the builds use it), the deploy user, and the
 * `github-runner` step of each environment `desired.runners` names (by app name, sorted): its
 * runner installed with `runner`, as deploy's user service as on a server the user owns, or
 * removed without. A plan that only removes runners installs nothing. Runners it does not name
 * are left alone, and a runner folder of another repository is never replaced or removed. There
 * is no edge, app record, ufw or web-filter step: the machine may be the user's desktop.
 *
 * It is hardened only as `desired.harden` asks (FR-1536), each part on its own: `ssh` adds the
 * server's `sshd` step (refused while OpsCrew logs in as root or a login has a password and no
 * key), `firewall` the `ssh-firewall` step (port 22 only from `sshFrom`, refused when that would
 * leave out the address OpsCrew connects from). A part OpsCrew put on the machine that `harden`
 * leaves out is removed, except what a server's apps there still need (the SSH firewall stays
 * while an app record has `home`). Without `harden` and without OpsCrew's hardening on the
 * machine, the plan has no hardening step; a plan that only removes runners leaves the hardening
 * as it is.
 * The plan is no one app's (`app` is ""); findings say to run `command` again once fixed.
 * {@link planUndo} takes the machine back.
 */
export function planRunnerHost(
  facts: HostFacts,
  desired: DesiredRunnerHost,
  command: string,
): HostPlan {
  const f = parseFacts(facts);
  const d = parseInput(
    DesiredRunnerHostSchema,
    desired,
    "The runner machine's settings are not valid",
    "Make the plan again with OpsCrew; if this keeps happening, report it.",
  );
  const runners = [...d.runners].sort((a, b) => a.app.localeCompare(b.app));
  const onlyRemovals = runners.length > 0 && runners.every((item) => item.runner === undefined);
  const plan = (steps: (HostStep | undefined)[], found: HostFinding[]): HostPlan => ({
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: "",
    steps: steps.filter((item): item is HostStep => item !== undefined),
    findings: found,
  });
  const findings = hostFindings(command);
  // The rest of the facts are unreliable: the findings say why nothing can be planned.
  const fatal = fatalFindings(f, findings);
  if (fatal.length > 0) return plan([], fatal);
  const ctx: MachineContext = { facts: f, found: [], findings };
  const hardening = onlyRemovals ? [] : hardeningSteps(ctx, d);
  // The SSH settings and the firewall change under the automatic undo, which needs flock.
  const guarded = (item: HostStep) =>
    item.id === "sshd" || (item.id === "ssh-firewall" && item.params.remove !== true);
  if (hardening.some((item) => guarded(item) && item.state === "change") && !f.flock) {
    ctx.found.push(findings.noFlock());
  }
  return plan(
    [
      ...(onlyRemovals
        ? []
        : [packageRepairStep(f), dockerStep(ctx), deployUserStep(ctx, d.repositoryUrl)]),
      ...hardening,
      ...runners.flatMap(({ app, runner, sops }) => {
        const runnerSt = ownRunnerStep(ctx, app, runner, d.repositoryUrl);
        const sopsSt = runnerSopsStep(f, app, sops, "root");
        return runner === undefined ? [sopsSt, runnerSt] : [runnerSt, sopsSt];
      }),
    ],
    ctx.found,
  );
}

/**
 * A runner machine's hardening steps as `desired.harden` asks: each part it names, and the
 * removal of each part OpsCrew put there that it leaves out (the SSH settings only while no app
 * of a server is on the machine, and the SSH firewall only while no app record there has `home`:
 * they are that server's too).
 */
function hardeningSteps(ctx: MachineContext, desired: DesiredRunnerHost): HostStep[] {
  const { facts } = ctx;
  const { harden, hostKeyType } = desired;
  const steps: HostStep[] = [];
  if (harden?.ssh && hostKeyType !== undefined) {
    steps.push(runnerSshdStep(ctx, hostKeyType));
  } else if (setupEntry(facts, "sshd") && otherActiveApps(facts.apps, "").length === 0) {
    const removal = sshdRemoval(facts, { remove: true });
    if (removal.state === "change") steps.push(removal);
  }
  if (harden?.firewall) steps.push(sshFirewallStep(ctx, harden.firewall.sshFrom));
  else if (
    sshFirewallPresent(facts) &&
    !readableRecords(facts.apps).some((record) => record.home !== undefined)
  ) {
    steps.push(sshFirewallRemoval());
  }
  return steps;
}
