import { join } from "node:path";
import { CloudflareClient } from "@opscrew/connector-cloudflare";
import {
  appDirs,
  DNS_UPDATER_CONFIG_DIR,
  DNS_UPDATER_SCRIPT,
  DNS_UPDATER_SERVICE_UNIT,
  DNS_UPDATER_TIMER_UNIT,
  DNS_UPDATER_VERSION,
  dnsUpdaterConfig,
  dnsUpdaterFileHashes,
  dnsUpdaterTimer,
  dockerStops32Bit,
  type HASHED_RUNTIME_FILES,
  type HostFacts,
  type HostPlan,
  type HostStep,
  type HostStepId,
  isTuningStep,
  MIN_DOCKER_MAJOR,
  planHost,
  type RuntimeFileName,
  runtimeFilePath,
  SECRET_RUNTIME_FILES,
  SHARED_DIRS,
  TAILSCALE_INTERFACE,
  tuningDifferences,
  tuningWishes,
  tunnelDir,
  tunnelOf,
  UFW_SSH_COMMENT,
  UFW_WEB_COMMENT,
  webFilterFileHashes,
  webFilterTable6Hash,
} from "@opscrew/connector-ssh-host";
import {
  errorText,
  isUserFacingError,
  listText,
  lowerFirst,
  readTextIfExists,
  sha256Hex,
  upperFirst,
} from "@opscrew/core";
import {
  APP_KAMAL_PROXY_SERVICE,
  addressUpdaterName,
  CANARY_FRONT_SERVICE,
  DEPLOY_SECRETS,
  EDGE_DIR,
  EDGE_PROJECT,
  EDGE_PROXIES,
  edgeProxy,
  GAME_AGENT_PROXY_SERVICE,
  GAME_AGENT_SERVICE,
  hasRemoteServices,
  homeIpv6Proxied,
  homeMode,
  keepNewerPins,
  type RuntimeContext,
  renderCompose,
  renderEdgeSite,
  serviceEnvSecret,
  serviceSpec,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  linuxGsmOf,
  releasedByUser,
  replicasOn,
  servicesOn,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { hasGameMigration } from "../game-migrate";
import { readHomeNetwork, sshSourcesUnknown } from "../home/network";
import { desiredHost, type OwnServerServices, ownTarget } from "../provision";
import {
  type FirstAppHost,
  hostPlanOptions,
  type OwnHomeRun,
  type OwnWebSources,
  ownWebFromCloudflare,
  ownWebSources,
  sharesOf,
} from "../provision/own";
import { readRequirements, recordedEdge, siteContext } from "../provision/render";
import type { CloudflareApi } from "../provision/types";
import {
  type CloudRunnerServices,
  cloudRunnerPlan,
  runnerKey,
  runnerPlace,
  serverRunner,
} from "../runners";
import { namedEnvironmentFlag } from "../runners/words";
import { committedText, lastHostSetup, passwordLoginChoice, readDeployPublicKey } from "../shared";
import { deployAgainText } from "../shared/deploy-words";
import { connectAndInspectOwnServer, type OwnServerSession } from "../shared/own-server";
import { encryptedValues } from "../shared/values-file";
import { servesWeb } from "../shares/first-app";
import { hasFirstAppFolder, readShares } from "../shares/reference";
import { PREVIEW_VALUES_FILE } from "../snapshot/drill-core";
import {
  type AppContainer,
  componentStatus,
  containerService,
  oneShotServices,
  serviceContainers,
} from "../status/components";
import { type ComponentStatusOptions, readServerContainers } from "../status/run";
import { TUNING_TITLE } from "../tuning";

/** One way the user's own server differs from what OpsCrew set up. Never a secret or an address. */
export interface HostDifference {
  /** The host step it belongs to; `record` for OpsCrew's host record, `app` for the app's containers and runtime files, `server` for other findings. */
  area: HostStepId | "record" | "app" | "server";
  /** What OpsCrew set up, in plain English. */
  title: string;
  /** What differs now, in plain English. */
  detail: string;
  /**
   * True when `opscrew provision` puts it back (a step of its host plan: SSH settings, OpsCrew's
   * ufw rules and an incoming "allow", the deploy user, the web filter, the connector, Portainer…).
   * False for what provision leaves alone (ufw rules added later, other default policies, the
   * runtime files and containers the deploy workflow writes, OpsCrew's record, what blocks
   * provision): those say their own next step where there is one.
   */
  restoredByProvision: boolean;
}

/**
 * Host drift of a server the user owns (FR-911), every difference found in host-step order; or of
 * a server OpsCrew created, its app's containers (FR-1331).
 */
export interface HostDrift {
  differences: HostDifference[];
  /** What could not be compared, and why. */
  notes?: string[];
}

/** Each host step in plain English, as drift titles its differences. */
export const AREA_TITLES: Readonly<Record<HostStepId, string>> = {
  "package-repair": "Packages",
  docker: "Docker",
  "docker-daemon": "Docker daemon settings (/etc/docker/daemon.json)",
  "deploy-user": "The deploy user",
  "deploy-key": "The app's deploy key",
  sshd: "SSH settings",
  ufw: "Firewall (ufw)",
  "ssh-firewall": "SSH firewall (nftables table inet opscrew)",
  "server-firewall": "Server's own firewall (nftables table inet opscrew-firewall)",
  "private-interface": "The provider's private network (the interface's settings)",
  "web-filter": "Web filter (only Cloudflare reaches ports 80 and 443)",
  network: "The private network (WireGuard)",
  "admin-ports": "The game's admin pages (only granted devices, in ufw)",
  "tailscale-mesh": "The private mesh network (Tailscale / Headscale)",
  "network-filter": "The private network's filter (only the app's servers and granted devices)",
  "public-ssh": "Public SSH (open or closed)",
  grant: "A device's login to a database or cache",
  fail2ban: "Brute-force protection (fail2ban)",
  "unattended-upgrades": "Automatic security updates",
  sysctl: "Kernel settings for the app's services (/etc/sysctl.d/90-opscrew.conf)",
  "ipv6-forwarding": "IPv6 forwarding for visitors' own addresses",
  "runtime-dirs": "Shared folders (/srv/edge, /srv/apps and /srv/data)",
  "app-dirs": "The app's folders (in /srv/apps and /srv/data)",
  "app-record": "The app's record (in /etc/opscrew/apps)",
  "dns-updater": "The address updater (keeps the app's DNS records at this server's address)",
  drills: "Scheduled restore drills (their recipe, values and cron line)",
  "data-volume": "The storage volume or folder",
  "data-crypt": "The encrypted data container (LUKS2, mount, scripts and unit)",
  storage: "The storage server's SFTP login and storage edge",
  "github-runner": "The GitHub Actions runner",
  "platform-runner": "The self-hosted runner",
  "runner-sops": "The runner's key for the encrypted file",
  edge: "The shared edge (/srv/edge)",
  "tunnel-connector": "Cloudflare Tunnel connector",
  portainer: "Portainer",
  "check-key": "The scheduled check's key",
  "unlock-key": "The scheduled encryption unlock key",
  "postgres-cold-fence": "The replacement PostgreSQL stock-path marker",
  "uptime-report": "The uptime report (the server's checks sent to the Cloudflare uptime Worker)",
  "dnssrv-acme-tls":
    "Let's Encrypt TLS through OpsCrew Managed DNS (ACME DNS-01 hook, root-only token, renewal timer)",
  beszel: "Beszel",
  alloy: "Grafana Alloy",
  monitoring: "OpsCrew's monitoring stack",
  gitea: "Self-hosted Gitea",
  headscale: "Self-hosted Headscale",
  previews: "The preview recipe, its key and its cleanup",
  "canary-rollout": "Canary rollout (kamal-proxy traffic split)",
  "game-agent": "Game-server action agent bounds manifest (/etc/opscrew/game-agent)",
  "game-migrate": "Game-server runtime migration between Docker and native LinuxGSM",
  linuxgsm:
    "Bare-metal LinuxGSM game server (its user, /srv/gamesrv, linuxgsm.sh and systemd unit)",
  "steam-login": "The game user's Steam login",
  "deploy-secrets": "The app's deploy secrets on its server",
  "mailcow-install": "mailcow (its folder, release and containers)",
  "mailcow-admin": "mailcow's admin password and mail domain",
  "mailcow-open": "mailcow's ports",
  "mailcow-snapshots": "mailcow's snapshots (their scripts, schedule and off-server copy)",
  "mailcow-restore": "A restore of mailcow",
  "copy-control": "Copy-control command and forced SSH key (/usr/local/sbin/opscrew-copy-control)",
  "crash-loop": "Crash-loop auto-rollback controller (units, script, bundle and recipe)",
  pool: "The program that makes and deletes servers on demand (units, script, bundle and recipe)",
  "pool-rehearsal": "The try of one server on demand",
  autoscale: "Bounded autoscaling controller (units, script, bundle and recipe)",
  "autoscale-pool": "The on-demand pool's credential on app",
};

const RUNTIME_FILES_TITLE = "OpsCrew's runtime files of the app";

function portList(value: string | number | boolean | undefined): string[] {
  return String(value ?? "")
    .split(" ")
    .filter((port) => port !== "");
}

function dockerDetails(facts: HostFacts): string[] {
  const docker = facts.docker;
  if (docker.kind === "absent") return ["Docker is not installed."];
  const out: string[] = [];
  const major = Number((docker.version ?? "").split(".")[0]);
  if (docker.version === null || !(major >= MIN_DOCKER_MAJOR)) {
    out.push(
      `Docker Engine ${docker.version ?? "(unknown version)"} is older than ${MIN_DOCKER_MAJOR}.`,
    );
  }
  if (dockerStops32Bit(docker.version)) {
    out.push(
      `Docker Engine ${docker.version} stops 32-bit programs in containers, such as SteamCMD, from using the network.`,
    );
  }
  if (!docker.composePlugin || !docker.buildxPlugin) {
    out.push("The Docker Compose or Buildx plugin is missing.");
  }
  if (!docker.running) out.push("Docker is not running.");
  return out;
}

function deployUserDetails(facts: HostFacts): string[] {
  const user = facts.deployUser;
  if (user === null) {
    return ["The deploy user no longer exists, so deploys from GitHub Actions cannot log in."];
  }
  return user.groups.includes("docker")
    ? []
    : ["The deploy user is no longer in the docker group."];
}

function deployKeyDetails(facts: HostFacts, step: HostStep): string[] {
  const user = facts.deployUser;
  // Said by the deploy user's own step.
  if (user === null) return [];
  const keys = String(step.params.keys ?? "")
    .split("\n")
    .filter((key) => key !== "");
  const id = (line: string) => line.trim().split(/\s+/).slice(0, 2).join(" ");
  const missing = keys.filter((key) => !user.keys.some((line) => id(line) === id(key)));
  if (user.keys.length === 0) {
    return ["The deploy user's authorized_keys no longer holds the deploy key."];
  }
  if (missing.length > 0) {
    return ["The deploy user's authorized_keys does not hold this project's deploy key."];
  }
  if (user.keys.length > keys.length) {
    return [
      `The deploy user's authorized_keys holds ${user.keys.length} keys; OpsCrew set up only the deploy key.`,
    ];
  }
  return [];
}

function sshdDetails(facts: HostFacts, step: HostStep): string[] {
  const sshd = facts.sshd;
  if (sshd === null) return ["OpsCrew could not read the SSH settings (sshd -T failed)."];
  const out: string[] = [];
  const root = String(step.params.permitRootLogin ?? "");
  if (root !== "" && sshd.permitRootLogin !== root) {
    out.push(`PermitRootLogin is ${sshd.permitRootLogin}; OpsCrew set ${root}.`);
  }
  if (step.params.disablePasswords === true && sshd.passwordAuthentication) {
    out.push("Password logins are on again.");
  }
  if (step.params.kbdInteractiveOff === true && sshd.kbdInteractiveAuthentication) {
    out.push("Keyboard-interactive logins are on again.");
  }
  if (sshd.dropIn === null) {
    out.push("OpsCrew's SSH settings file /etc/ssh/sshd_config.d/10-opscrew.conf is missing.");
  } else if (out.length === 0 && !facts.pendingUndo.sshd) {
    out.push("OpsCrew's SSH settings file /etc/ssh/sshd_config.d/10-opscrew.conf was edited.");
  }
  if (facts.pendingUndo.sshd) {
    out.push(
      "An automatic undo of an SSH change from an interrupted run is still waiting on the server.",
    );
  }
  return out;
}

function ufwDetails(facts: HostFacts, step: HostStep, website: boolean): string[] {
  const out: string[] = [];
  if (facts.firewall.ufw === "absent") out.push("ufw is no longer installed.");
  else if (facts.firewall.ufw === "inactive") out.push("The firewall (ufw) is off.");
  const ssh = portList(step.params.sshRulePorts);
  if (facts.firewall.ufw === "active" && ssh.length > 0) {
    out.push(`ufw no longer lets SSH in on port ${listText(ssh)}.`);
  }
  const web = portList(step.params.webRules);
  if (facts.firewall.ufw === "active" && web.length > 0) {
    out.push(`ufw no longer allows web traffic (${listText(web)}).`);
  }
  if (
    step.params.web === false &&
    facts.firewall.ufwRules.some((rule) => rule.comment === "opscrew-web")
  ) {
    out.push(
      website
        ? "ufw still lets web traffic in, although the app is served through the Cloudflare Tunnel."
        : "ufw still lets web traffic in, although no app on this server needs it.",
    );
  }
  if (facts.pendingUndo.ufw) {
    out.push(
      "An automatic undo of a firewall change from an interrupted run is still waiting on the server.",
    );
  }
  // Without OpsCrew's record of ufw, the default policy is told here (else by ufwSinceSetup).
  if (step.params.denyIncoming === true && firstSetupEntry(facts, "ufw") === undefined) {
    out.push(
      'ufw lets every incoming connection in: its default policy for incoming traffic is "allow". `opscrew provision` sets it to deny.',
    );
  }
  return out;
}

/** The ranges of one family (IPv4 by default) a web-filter step lets in. */
function filterRanges(
  step: Pick<HostStep, "params"> | undefined,
  family: "ipv4" | "ipv6" = "ipv4",
): string[] | undefined {
  if (step === undefined || typeof step.params[family] !== "string") return undefined;
  return String(step.params[family]).split(" ").filter(Boolean);
}

const sameNetworks = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((net) => b.includes(net));

const IPV6_FILTER = "OpsCrew's IPv6 filter (the nftables table inet opscrew-web)";

const NEXT_STEP =
  "Run `opscrew provision`: it shows the change and applies it only after you approve it.";

/**
 * The web filter differs from what the plan wants now: removed or edited on the server, its unit
 * off or no longer following nftables.service, Cloudflare's ranges changed since the last applied
 * host plan (`applied`), a filter left although the site is no longer served directly behind
 * Cloudflare's proxy, and with IPv6 OpsCrew's table missing, flushed or edited, or left although
 * the site is no longer published on IPv6.
 */
function webFilterDetails(
  facts: HostFacts,
  step: HostStep,
  web: boolean,
  applied?: HostPlan,
): string[] {
  if (step.params.remove === true) {
    if (!web) {
      return [
        "OpsCrew's web filter is still on the server, although no app on it is served directly behind Cloudflare's proxy.",
      ];
    }
    return [
      "OpsCrew's web filter is still on the server, although the site is no longer served directly behind Cloudflare's proxy, so visitors who do not come through Cloudflare cannot reach it.",
    ];
  }
  const wf = facts.webFilter;
  const ipv6 = filterRanges(step, "ipv6");
  const last = applied?.steps.find((item) => item.id === "web-filter");
  const last6 = filterRanges(last, "ipv6");
  // IPv6 ranges are compared only when both plans have them (a switch of family is no change of
  // Cloudflare's list).
  const both6 = ipv6 !== undefined && last6 !== undefined;
  const wanted = [...(filterRanges(step) ?? []), ...(both6 ? ipv6 : [])];
  const last4 = filterRanges(last);
  const before = last4 === undefined ? undefined : [...last4, ...(both6 ? last6 : [])];
  const out: string[] = [];
  if (wf.files.script === null && wf.rules4.chain === null) {
    return [
      `The web filter is missing, so visitors can reach your server around Cloudflare. ${NEXT_STEP}`,
    ];
  }
  if (before !== undefined && !sameNetworks(before, wanted)) {
    const added = wanted.filter((net) => !before.includes(net)).length;
    const dropped = before.filter((net) => !wanted.includes(net)).length;
    const parts = [
      ...(added > 0 ? [`${added} new`] : []),
      ...(dropped > 0 ? [`${dropped} no longer listed`] : []),
    ];
    out.push(
      `Cloudflare's IP ranges changed since the last provision (${parts.join(", ")}), and the filter still lets in only the old list. ${NEXT_STEP}`,
    );
  } else {
    if (wf.files.dropIn === null) {
      out.push(
        `Docker no longer requires the web filter (the docker.service.d drop-in is missing), so after a restart Docker could publish the web ports without it. ${NEXT_STEP}`,
      );
    }
    if (!wf.enabled || !wf.active) {
      out.push(`The web filter's unit is not enabled and running. ${NEXT_STEP}`);
    }
    const chain = wf.rules4.chain;
    if (chain === null || !chain.dropsRest || chain.other > 0) {
      out.push(`OpsCrew's chain OPSCREW-WEB was removed or edited. ${NEXT_STEP}`);
    } else if (wf.rules4.dockerUser.leading.length < 3) {
      out.push(
        `OpsCrew's jumps are no longer the first rules of DOCKER-USER, so another rule may let visitors in around Cloudflare. ${NEXT_STEP}`,
      );
    }
    const ranges = { ipv4: filterRanges(step) ?? [], ...(ipv6 !== undefined ? { ipv6 } : {}) };
    const nftDropIn = "/etc/systemd/system/opscrew-web-filter.service.d/nftables.conf";
    if (wf.files.nftDropIn === undefined) {
      out.push(
        `The web filter no longer follows nftables.service (its drop-in ${nftDropIn} is missing), so restarting or reloading nftables would leave the web ports unfiltered. ${NEXT_STEP}`,
      );
    } else if (wf.files.nftDropIn !== webFilterFileHashes(ranges).nftDropIn) {
      out.push(
        `The web filter's drop-in for nftables.service (${nftDropIn}) is an older OpsCrew's or was edited. With an older one, Docker can stay stopped when nftables reloads several times within a minute. ${NEXT_STEP}`,
      );
    }
    if (ipv6 !== undefined && wf.table6 === undefined) {
      out.push(
        `${IPV6_FILTER} is missing, so visitors can reach the site over IPv6 around Cloudflare. ${NEXT_STEP}`,
      );
    } else if (ipv6 !== undefined && wf.table6 !== webFilterTable6Hash(ipv6)) {
      out.push(
        `${IPV6_FILTER} was flushed or edited, so it may let visitors reach the site over IPv6 around Cloudflare. ${NEXT_STEP}`,
      );
    }
    if (step.params.removeIpv6 === true) {
      out.push(
        `The site is no longer published on IPv6, but ${IPV6_FILTER} is still on the server. ${NEXT_STEP}`,
      );
    }
  }
  return out;
}

/** `path` is not root's with the permission bits `mode`: what it is, and what OpsCrew set. */
function rootFileDetail(
  path: string,
  file: { mode: string; owner: string } | null | undefined,
  mode: string,
  why = "",
): string[] {
  if (file === null || file === undefined || (file.owner === "root" && file.mode === mode)) {
    return [];
  }
  return [
    `${path} is owned by ${file.owner} with mode ${file.mode}; OpsCrew set root and ${mode}${why}.`,
  ];
}

/**
 * The app's address updater differs from what the plan wants now: its config edited (by field,
 * never a value), the config or token file's owner or mode (never the token or its hash), its
 * timer off, and the shared folder, script and units (missing, older, edited, or their owner or
 * mode); or an updater left although the app no longer keeps its records from the server.
 */
function dnsUpdaterDetails(facts: HostFacts, step: HostStep, app: string): string[] {
  if (step.params.remove === true) {
    return [
      `The address updater of "${app}" is still on the server, although the app's DNS records are no longer kept from there.`,
    ];
  }
  const own = facts.dnsUpdaters?.find((item) => item.app === app);
  // Without an instance (and so without a token) the step is blocked; its finding says so.
  if (own === undefined) return [];
  const configPath = `${DNS_UPDATER_CONFIG_DIR}/${app}.json`;
  const out: string[] = [];
  if (own.config === null) {
    out.push(`${configPath} is no longer the address updater's config (it was edited or damaged).`);
  } else {
    const p = step.params;
    const wanted = dnsUpdaterConfig(app, {
      zoneId: String(p.zoneId),
      name: String(p.name),
      proxied: p.proxied === true,
      ipv4: p.ipv4 === true,
      ipv6: p.ipv6 === true,
    });
    const config = own.config;
    const fields = (Object.keys(wanted) as (keyof typeof wanted)[]).filter(
      (key) => config[key] !== wanted[key],
    );
    if (fields.length > 0) {
      out.push(
        `${configPath} was edited: its ${listText(fields)} no longer ${fields.length === 1 ? "matches" : "match"} opscrew/plan.yaml.`,
      );
    }
  }
  out.push(...rootFileDetail(configPath, own.configFile, "600"));
  if (own.token.present) {
    out.push(
      ...rootFileDetail(
        `${DNS_UPDATER_CONFIG_DIR}/${app}.token`,
        own.token,
        "600",
        ", so only root can read the updater's token",
      ),
    );
  }
  if (!own.timer.enabled || !own.timer.active) {
    out.push(
      `The updater's timer ${dnsUpdaterTimer(app)} is not enabled and running, so the site's DNS records no longer follow your home's address.`,
    );
  }
  const files = facts.dnsUpdaterFiles;
  out.push(...rootFileDetail(DNS_UPDATER_CONFIG_DIR, files?.dir, "700"));
  if (
    files === undefined ||
    files.version === null ||
    files.version < DNS_UPDATER_VERSION ||
    files.script === null ||
    files.service === null ||
    files.timer === null
  ) {
    out.push(
      `The updater's script (${DNS_UPDATER_SCRIPT}) or its systemd units are missing or older than this OpsCrew's.`,
    );
  } else if (files.version === DNS_UPDATER_VERSION) {
    const hashes = dnsUpdaterFileHashes();
    const shared = [
      { path: DNS_UPDATER_SCRIPT, file: files.script, sha256: hashes.script, mode: "755" },
      { path: DNS_UPDATER_SERVICE_UNIT, file: files.service, sha256: hashes.service, mode: "644" },
      { path: DNS_UPDATER_TIMER_UNIT, file: files.timer, sha256: hashes.timer, mode: "644" },
    ];
    for (const { path, file, sha256, mode } of shared) {
      if (file.sha256 !== sha256) out.push(`${path} was edited.`);
      out.push(...rootFileDetail(path, file, mode));
    }
  }
  return out;
}

/** The first setup entry of `step` in OpsCrew's host record: the value before OpsCrew's change. */
function firstSetupEntry(facts: HostFacts, step: HostStepId) {
  return facts.record?.changes.find((entry) => entry.step === step && entry.purpose === "setup");
}

/** ufw words that start a rule in `ufw show added`; a comma elsewhere is part of a port list. */
const UFW_RULE_START = /^(allow|deny|reject|limit|route|insert|prepend)\b/;

/** The record's `rules` (`ufw show added` without `ufw ` and comments, comma-joined). */
function recordedRules(value: string | number | boolean | undefined): Set<string> {
  const rules: string[] = [];
  for (const part of String(value ?? "").split(",")) {
    const text = part.trim();
    if (text === "") continue;
    const last = rules.length - 1;
    // `allow 80,443/tcp` was split at its port list: put it back together.
    if (!UFW_RULE_START.test(text) && last >= 0) rules[last] = `${rules[last]},${text}`;
    else rules.push(text);
  }
  return new Set(rules);
}

/** A ufw rule as shown in drift: addresses in it are replaced, so none is ever printed. */
function shownRule(rule: string): string {
  return rule
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?\b/g, "<address>")
    .replace(
      /(?<![\w:])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?:\/\d{1,3})?(?![\w:])/g,
      "<address>",
    );
}

const UFW_POLICY_WORDS = /^(allow|deny|reject)$/;

/** A ufw change since OpsCrew's setup, and whether `opscrew provision` puts it back. */
interface UfwChange {
  detail: string;
  restoredByProvision: boolean;
}

/**
 * What changed in ufw since OpsCrew set the server up, from the first setup entry of OpsCrew's host
 * record (FR-911): rules added afterwards (the current rules minus the rules that were there before
 * OpsCrew minus OpsCrew's own commented rules), and default policies other than the ones OpsCrew
 * left (deny incoming and allow outgoing when it turned ufw on, deny incoming when ufw was on but
 * let everything in, else the ones it found). `opscrew provision` removes none of the user's rules
 * and resets no policy other than an incoming "allow" (its ufw `step` sets `denyIncoming` then):
 * that one says provision sets it back; every other change comes with what to do.
 */
function ufwSinceSetup(facts: HostFacts, step: HostStep): UfwChange[] {
  const entry = firstSetupEntry(facts, "ufw");
  if (entry === undefined || facts.firewall.ufw === "absent") return [];
  const out: UfwChange[] = [];
  const before = recordedRules(entry.previous.rules);
  const ours = new Set<string | null>([UFW_SSH_COMMENT, UFW_WEB_COMMENT]);
  const added = [
    ...new Set(
      facts.firewall.ufwRules
        .filter((rule) => !ours.has(rule.comment) && !before.has(rule.rule))
        .map((rule) => rule.rule),
    ),
  ];
  for (const rule of added) {
    out.push({
      detail: `ufw has a rule that was added after OpsCrew set the server up: ${shownRule(rule)}. If you added it on purpose, nothing needs to change; otherwise find it with \`sudo ufw status numbered\` on the server and remove it with \`sudo ufw delete <number>\`.`,
      restoredByProvision: false,
    });
  }
  const current = facts.firewall.ufwDefaults;
  if (current === null) return out;
  const turnedOn = entry.previous.active === false;
  const previous = (key: string) => {
    const value = entry.previous[key];
    return typeof value === "string" && UFW_POLICY_WORDS.test(value) ? value : undefined;
  };
  // OpsCrew also set deny incoming when ufw was on but let everything in.
  const setDeny = turnedOn || previous("defaultIncoming") === "allow";
  const expected = {
    incoming: setDeny ? "deny" : previous("defaultIncoming"),
    outgoing: turnedOn ? "allow" : previous("defaultOutgoing"),
    routed: previous("defaultRouted"),
  };
  const setByOpsCrew = { incoming: setDeny, outgoing: turnedOn, routed: false };
  const traffic = { incoming: "incoming", outgoing: "outgoing", routed: "routed (forwarded)" };
  // Provision's host plan sets an incoming "allow" back to deny, and no other policy.
  const deniesIncoming =
    step.state === "change" && step.params.denyIncoming === true && current.incoming === "allow";
  for (const key of ["incoming", "outgoing", "routed"] as const) {
    const wanted = expected[key];
    if (wanted === undefined || current[key] === wanted) continue;
    const source = setByOpsCrew[key]
      ? `OpsCrew set ${wanted}`
      : `it was ${wanted} when OpsCrew set the server up`;
    if (key === "incoming" && deniesIncoming && wanted === "deny") {
      out.push({
        detail: `ufw's default policy for incoming traffic is allow; ${source}. \`opscrew provision\` sets it to deny again.`,
        restoredByProvision: true,
      });
      continue;
    }
    out.push({
      detail: `ufw's default policy for ${traffic[key]} traffic is ${current[key]}; ${source}. If you changed it on purpose, nothing needs to change; otherwise put it back with \`sudo ufw default ${wanted} ${key}\` on the server.`,
      restoredByProvision: false,
    });
  }
  return out;
}

/** What OpsCrew renders now for the runtime files the deploy workflow copies to the server. */
export interface ExpectedRuntimeFiles {
  /** SHA-256 of each rendered file (`compose.yaml`, the `site`) as OpsCrew renders it now. */
  rendered: Readonly<Partial<Record<(typeof HASHED_RUNTIME_FILES)[number], string>>>;
  /** Where the app's site is on the server: the site file of the plan's proxy on the shared edge. */
  sitePath: string;
  /**
   * The env files of the services the deploy workflow writes on the app's server, by service name:
   * each enabled service there reads `<name>.env` (Postgres's `db` reads `db.env`).
   */
  serviceEnvFiles: Readonly<Record<string, { title: string; secret: string }>>;
  /**
   * The fixed runtime files the deploy workflow never writes for a native LinuxGSM game: the image
   * and the site always, and the Compose file and `app.env` where nothing needs them (093). A
   * missing one is no difference.
   */
  neverWritten?: ReadonlySet<string>;
}

/** {@link ExpectedRuntimeFiles.neverWritten} of a native game's host; none for any other app. */
function neverWritten(
  plan: DeployPlan,
  serverAgent: RuntimeContext["serverAgent"],
): Pick<ExpectedRuntimeFiles, "neverWritten"> {
  if (linuxGsmOf(plan) === undefined) return {};
  const compose =
    serverAgent === "on" || componentStatus(plan, [], APP_SERVER).components.length > 0;
  return {
    neverWritten: new Set([
      "site",
      ".env",
      ...(compose ? [] : ["compose.yaml"]),
      ...(compose || hasRemoteServices(plan) ? [] : ["app.env"]),
    ]),
  };
}

/**
 * The SHA-256 of `opscrew/runtime/compose.yaml` and the app's site file for the server's proxy
 * (`opscrew/runtime/edge/sites/<app>.caddy`, `.conf` or `.vhconf`) as OpsCrew renders them from
 * `plan` now (the deploy workflow copies exactly these to the app's folder and the shared edge). The site
 * gets what provision renders it with (`siteContext`: its origin TLS, additions and Cloudflare's
 * ranges) and the contact email for certificates, so no secret and no connection is needed. The
 * Compose file has OpsCrew's agent as provision renders it (`ctx.serverAgent`, with the version)
 * and keeps the newer pins of `committedCompose`, its committed copy (FR-1222).
 */
export function expectedRuntimeFiles(
  plan: DeployPlan,
  ctx: Pick<
    RuntimeContext,
    | "opscrewVersion"
    | "acmeEmail"
    | "originTls"
    | "additions"
    | "additionsRealIp"
    | "cloudflareRanges"
    | "serverAgent"
  >,
  committedCompose = "",
): ExpectedRuntimeFiles {
  // The site file does not depend on the repository or the deploy key (a test checks both files
  // match the full render), so these stay empty here.
  const full: RuntimeContext = { ...ctx, github: { owner: "", repo: "" }, deploySshPublicKey: "" };
  const [site] = renderEdgeSite(plan, full);
  return {
    rendered: {
      "compose.yaml": sha256Hex(
        keepNewerPins(
          committedCompose,
          renderCompose(plan, { opscrewVersion: ctx.opscrewVersion, serverAgent: ctx.serverAgent })
            .content,
        ),
      ),
      ...(site !== undefined ? { site: sha256Hex(site.content) } : {}),
    },
    sitePath: `${EDGE_DIR}/sites/${plan.app.name}.${EDGE_PROXIES[edgeProxy(plan)].site}`,
    // The standby's env file too: the deploy writes one wherever a copy of the database runs.
    serviceEnvFiles: Object.fromEntries(
      [...servicesOn(plan, APP_SERVER), ...replicasOn(plan, APP_SERVER)].map((service) => [
        `${service.name}.env`,
        { title: serviceSpec(service.kind).title, secret: serviceEnvSecret(service.name) },
      ]),
    ),
    ...neverWritten(plan, ctx.serverAgent),
  };
}

const redeploy = (plan: DeployPlan | undefined): string =>
  `${deployAgainText(plan)}: it copies OpsCrew's version to the server.`;

/** Why each of the app's fixed runtime files matters, said when it is missing. */
const RUNTIME_FILE_ROLE: Readonly<Record<string, string>> = {
  "compose.yaml": "which defines the app's containers",
  site: "the app's site on the shared web server",
  ".env": "which names the image the app runs",
  "app.env": `the app's settings from the GitHub secret ${DEPLOY_SECRETS.appEnv}`,
};

/** Why `name` matters, said when it is missing: a fixed runtime file, or a service's env file. */
function runtimeFileRole(name: string, expected: ExpectedRuntimeFiles): string {
  const service = expected.serviceEnvFiles[name];
  return service === undefined
    ? (RUNTIME_FILE_ROLE[name] ?? "")
    : `the settings of ${service.title} from the GitHub secret ${service.secret}`;
}

/**
 * How OpsCrew's runtime files of the app (in its folder, and its site on the shared edge) differ
 * from what OpsCrew renders now (FR-911, US4/AC1): a rendered file edited, replaced or missing,
 * and a file with secrets missing, owned by someone else than deploy, or readable by other users.
 * The env files of the plan's services come from the catalog ({@link expectedRuntimeFiles}).
 * Files that hold secrets are compared by presence, owner and mode only; no file content is ever
 * read. Missing files count only once the app was deployed (the deploy workflow writes them on
 * its first run). Other apps' files are never looked at.
 */
export function runtimeFileDetails(
  facts: HostFacts,
  app: string,
  expected: ExpectedRuntimeFiles,
  deployed: boolean,
  /** The app's plan, which says what writes its files again; unset: its pipeline does. */
  plan?: DeployPlan,
): string[] {
  const folder = appDirs(app).app;
  const released = plan !== undefined && releasedByUser(plan);
  // No app folder at all is reported with the app's folders already.
  if (facts.dirs.find((dir) => dir.path === folder)?.kind !== "dir") return [];
  const out: string[] = [];
  const files = facts.runtimeFiles.filter((item) => item.app === app);
  const unreported = Object.keys(expected.serviceEnvFiles)
    .filter((name) => !files.some((file) => file.name === name))
    .map((name) => ({ app, name: name as RuntimeFileName, kind: "absent" as const }));
  for (const file of [...files, ...unreported]) {
    const path = file.name === "site" ? expected.sitePath : runtimeFilePath(app, file.name);
    const wanted = (expected.rendered as Record<string, string | undefined>)[file.name];
    // The files with secrets, each service's `<service>.env` included.
    const secret =
      (SECRET_RUNTIME_FILES as readonly string[]).includes(file.name) || file.name.endsWith(".env");
    if (file.kind === "absent") {
      if (expected.neverWritten?.has(file.name)) continue;
      const role = runtimeFileRole(file.name, expected);
      if (deployed && role !== "") out.push(`${path} (${role}) is missing. ${redeploy(plan)}`);
      continue;
    }
    if (file.kind !== "file") {
      out.push(
        `${path} is no longer a regular file (it is a symbolic link or something else), so OpsCrew does not look into it. Remove it on the server, then ${lowerFirst(redeploy(plan))}`,
      );
      continue;
    }
    if (wanted !== undefined && file.sha256 !== wanted) {
      out.push(
        `${path} differs from what OpsCrew renders from opscrew/plan.yaml now: it was edited on the server, or ${released ? "no release has" : "the deploy workflow has not"} copied the current version yet. ${redeploy(plan)}`,
      );
    }
    if (secret && file.name !== ".env") {
      if (file.owner !== "deploy") {
        out.push(
          `${path} is owned by ${file.owner ?? "?"}:${file.group ?? "?"}, so ${released ? "a release" : "the deploy workflow"} (which logs in as deploy) may not be able to replace it. Run \`chown deploy:deploy ${path}\` as root on the server.`,
        );
      }
      if (!/^0?[0-7]00$/.test(file.mode ?? "")) {
        out.push(
          `${path} holds secrets but other users on the server can read it (mode ${file.mode ?? "?"}). Run \`chmod 600 ${path}\` on the server.`,
        );
      }
    }
  }
  return out;
}

function fail2banDetails(facts: HostFacts): string[] {
  if (!facts.packages.fail2ban) return ["fail2ban is no longer installed."];
  if (!facts.fail2ban.active) return ["fail2ban is not running."];
  return [
    "OpsCrew's fail2ban jail for SSH (/etc/fail2ban/jail.d/opscrew.local) is missing or was edited.",
  ];
}

function upgradesDetails(facts: HostFacts): string[] {
  if (!facts.packages.unattendedUpgrades) return ["unattended-upgrades is no longer installed."];
  const out: string[] = [];
  if (!facts.autoUpgrades) out.push("Daily security updates are turned off in apt's settings.");
  if (!facts.autoUpgradesService) out.push("The unattended-upgrades service is disabled.");
  return out;
}

/** How the folders `paths` differ from what OpsCrew set up (deploy:deploy, mode 750). */
function dirDetails(facts: HostFacts, paths: readonly string[]): string[] {
  return paths.flatMap((path) => {
    const dir = facts.dirs.find((item) => item.path === path);
    if (dir === undefined || dir.kind === "absent") return [`${path} is missing.`];
    if (dir.kind !== "dir") return [`${path} is no longer a directory.`];
    if (dir.owner === "deploy" && dir.group === "deploy" && dir.mode === "750") return [];
    return [
      `${path} is owned by ${dir.owner ?? "?"}:${dir.group ?? "?"} with mode ${dir.mode ?? "?"}; OpsCrew set deploy:deploy and 750.`,
    ];
  });
}

function appRecordDetails(facts: HostFacts, app: string): string[] {
  if (!facts.apps.some((item) => item.name === app)) {
    return [`The app's record /etc/opscrew/apps/${app}.json is missing.`];
  }
  return facts.ready ? [] : ["The setup-finished flag /var/lib/opscrew-ready is missing."];
}

/** The app's own tunnel connector; other apps' connectors are theirs to check. */
function tunnelDetails(facts: HostFacts, step: HostStep, app: string): string[] {
  const tunnel = tunnelOf(facts, app);
  if (step.params.remove === true) {
    return [
      "The app's tunnel connector is still on the server, although the app is served directly now.",
    ];
  }
  if (!tunnel.installed) {
    return [`The tunnel connector's files in ${tunnelDir(app)} are missing.`];
  }
  const out: string[] = [];
  if (tunnel.tunnelId !== null && tunnel.tunnelId !== step.params.tunnelId) {
    out.push("The connector runs for another tunnel than the one OpsCrew created.");
  }
  if (tunnel.composeSha256 !== sha256Hex(String(step.params.compose ?? ""))) {
    out.push("The connector's Compose file was edited.");
  }
  if (!tunnel.secretFile) out.push("The connector's token file is missing.");
  if (!tunnel.running) {
    out.push("The tunnel connector is not running, so the app cannot be reached.");
  }
  return out;
}

function portainerDetails(facts: HostFacts, step: HostStep): string[] {
  const portainer = facts.portainer;
  if (step.params.remove === true) {
    return ["Portainer is still on the server, although it is turned off for this project."];
  }
  if (!portainer.installed) return ["Portainer's files in /srv/opscrew/portainer are missing."];
  const out: string[] = [];
  if (portainer.composeSha256 !== sha256Hex(String(step.params.composeFinal ?? ""))) {
    out.push("Portainer's Compose file was edited.");
  }
  if (!portainer.running) out.push("Portainer is not running.");
  if (portainer.secretFile) out.push("Portainer's one-time password file is still on the server.");
  return out;
}

/** What differs in the `tailscale-mesh` step on a server, from its inspected facts. */
export function tailscaleMeshDetails(facts: HostFacts, step: HostStep): string[] {
  const provider = step.params.provider === "headscale" ? "Headscale" : "Tailscale";
  const hostname = String(step.params.hostname ?? "");
  const sshPort = Number(step.params.sshPort ?? 22);
  const ts = facts.tailscale;
  const hasUfwSsh = facts.firewall.ufwRules.some(
    (item) => item.rule === `allow in on ${TAILSCALE_INTERFACE} to any port ${sshPort} proto tcp`,
  );
  if (step.params.remove === true) {
    const out: string[] = [];
    if (ts?.running === true && ts.backendState === "Running") {
      out.push(`This server is still connected to the ${provider} mesh network.`);
    }
    if (hasUfwSsh) {
      out.push(
        `ufw still allows SSH on port ${sshPort} over ${TAILSCALE_INTERFACE} after leaving the mesh.`,
      );
    }
    return out;
  }
  if (ts === undefined || !ts.installed) {
    return [
      `Tailscale is not installed on this server, so it is not on the ${provider} mesh network. Run \`opscrew vpn mesh ${String(step.params.provider ?? "tailscale")}\` to join it.`,
    ];
  }
  const out: string[] = [];
  if (!ts.running) {
    out.push(`The tailscaled service is not running, so this server is off the ${provider} mesh.`);
  } else if (ts.backendState !== "Running") {
    out.push(
      `This server left the ${provider} mesh network (state: ${ts.backendState ?? "unknown"}). Run \`opscrew vpn mesh ${String(step.params.provider ?? "tailscale")}\` to rejoin it.`,
    );
  } else if (hostname !== "" && ts.hostname !== hostname) {
    out.push(
      `This server's ${provider} mesh hostname is "${ts.hostname ?? "(none)"}"; OpsCrew planned "${hostname}".`,
    );
  }
  if (ts.netfilterMode !== undefined && ts.netfilterMode !== "off") {
    out.push(
      `Tailscale netfilter mode is "${ts.netfilterMode ?? "unknown"}"; OpsCrew requires --netfilter-mode=off so ufw and the ${TAILSCALE_INTERFACE} filter are the only firewall rules.`,
    );
  }
  if (facts.firewall.ufw === "active" && !hasUfwSsh) {
    out.push(`ufw no longer allows SSH on port ${sshPort} over ${TAILSCALE_INTERFACE}.`);
  }
  return out;
}

/**
 * What differs for one step of `app`'s setup plan that is not in place, in plain English. `web`:
 * the app has a website.
 */
function stepDetails(
  facts: HostFacts,
  step: HostStep,
  app: string,
  web: boolean,
  applied?: HostPlan,
): string[] {
  switch (step.id) {
    case "package-repair":
      return ["A package installation stopped part-way (dpkg was interrupted)."];
    case "docker":
      return dockerDetails(facts);
    case "docker-daemon":
      return [
        "/etc/docker/daemon.json with OpsCrew's settings (log rotation, no-new-privileges, live-restore) is missing.",
      ];
    case "deploy-user":
      return deployUserDetails(facts);
    case "deploy-key":
      return deployKeyDetails(facts, step);
    case "sshd":
      return sshdDetails(facts, step);
    case "ufw":
      return ufwDetails(facts, step, web);
    case "ssh-firewall":
      return ["OpsCrew's SSH firewall (the nftables table inet opscrew) is not as planned."];
    case "web-filter":
      return webFilterDetails(facts, step, web, applied);
    case "fail2ban":
      return fail2banDetails(facts);
    case "unattended-upgrades":
      return upgradesDetails(facts);
    case "sysctl":
      return [
        `The kernel's ${String(step.params.settings).replaceAll("=", " is below the ")} the app's services need, or /etc/sysctl.d/90-opscrew.conf no longer keeps it.`,
      ];
    case "ipv6-forwarding":
      return [
        "Docker may not turn on IPv6 forwarding yet, so your app sees an address of Docker's for visitors over IPv6.",
      ];
    case "runtime-dirs":
      return dirDetails(facts, SHARED_DIRS);
    case "app-dirs": {
      const dirs = appDirs(app);
      return dirDetails(facts, [dirs.app, dirs.data]);
    }
    case "app-record":
      return appRecordDetails(facts, app);
    case "dns-updater":
      return dnsUpdaterDetails(facts, step, app);
    case "drills":
      return [
        "The scheduled restore drill's recipe, its values file or its line in the deploy user's crontab is not as planned.",
      ];
    // T1511 adds the runner's drift.
    case "github-runner":
    case "platform-runner":
      return [];
    case "runner-sops":
      return step.reason === undefined ? [] : [step.reason];
    // Only in a teardown: never in the setup plan drift compares with.
    case "edge":
      return [];
    case "tunnel-connector":
      return tunnelDetails(facts, step, app);
    case "portainer":
      return portainerDetails(facts, step);
    // Planned by planNetwork, planPublicSsh, planServerFirewall, planGrant, planDataVolume, planDataCrypt and planStorage, never in the setup plan drift compares with.
    case "data-volume":
    case "data-crypt":
    case "storage":
    case "network":
    case "network-filter":
    case "admin-ports":
    case "public-ssh":
    case "server-firewall":
    case "private-interface":
    case "grant":
      return [];
    case "tailscale-mesh":
      return tailscaleMeshDetails(facts, step);
    // Planned by planAddon and planUptimeReport, never in the setup plan drift compares with.
    case "check-key":
    case "unlock-key":
    case "postgres-cold-fence":
    case "uptime-report":
    case "dnssrv-acme-tls":
    case "beszel":
    case "alloy":
    case "monitoring":
    case "gitea":
    case "headscale":
    case "previews":
    case "canary-rollout":
    case "steam-login":
    case "deploy-secrets":
      return [];
    case "game-agent":
      return [
        "The root-owned game-server bounds manifest (/etc/opscrew/game-agent) is missing or its SHA-256 differs from opscrew/plan.yaml.",
      ];
    case "game-migrate":
      return [];
    case "linuxgsm":
      // Its own host plan, compared by `linuxGsmDrift` (./linuxgsm).
      return [];
    case "mailcow-install":
    case "mailcow-admin":
    case "mailcow-open":
    case "mailcow-snapshots":
    case "mailcow-restore":
      // Their own host plan, compared by `mailServerDrift` (./mail-server).
      return [];
    case "copy-control":
      return [
        "The copy-control script (/usr/local/sbin/opscrew-copy-control) or its forced-command authorized_keys line is missing or differs from the approved plan.",
      ];
    case "crash-loop":
      return [
        "The crash-loop auto-rollback controller's recipe, units, script, bundle or timer differs from the approved plan.",
      ];
    case "autoscale":
      return [
        "The bounded autoscaling controller's recipe, units, script, bundle or timer differs from the approved plan.",
      ];
    case "pool":
      return [
        "The recipe, units, script, bundle or timer of the program that makes and deletes servers on demand differs from the approved plan.",
      ];
    case "pool-rehearsal":
      return [
        "No server on demand was tried yet where the approved plan makes them, so scaling with them isn't on.",
      ];
    case "autoscale-pool":
      return ["The on-demand pool's credential on app is missing or isn't the approved one."];
  }
}

const startsComponents = (plan: DeployPlan): string =>
  `${deployAgainText(plan)}: it starts every component.`;

/**
 * How the app's containers `containers` (its Compose project's) differ from the plan's components
 * (FR-1331): no container at all, a component with no container, a container of a component the
 * plan no longer runs (each once the app was deployed, except the last), and stopped containers
 * (one-shot ones left out). Shared by a server the user owns and the servers OpsCrew creates;
 * `server` is the app's server (`app`, the default) or an extra one, whose components are its
 * services.
 */
export function containerDifferences(
  plan: DeployPlan,
  containers: readonly AppContainer[],
  deployed: boolean,
  server = APP_SERVER,
): HostDifference[] {
  const gameMigrating = hasGameMigration(plan);
  const gameServices = new Set(["app", GAME_AGENT_SERVICE, GAME_AGENT_PROXY_SERVICE]);
  const app = { area: "app" as const, restoredByProvision: false };
  const ofContainers = { ...app, title: "The app's containers" };
  if (containers.length === 0) {
    // A native game with every service on another server runs nothing in Docker here (093).
    if (
      linuxGsmOf(plan) !== undefined &&
      componentStatus(plan, [], server).components.length === 0
    ) {
      return [];
    }
    if (
      gameMigrating &&
      componentStatus(plan, [], server).components.every((c) => gameServices.has(c.service))
    ) {
      return [];
    }
    return deployed
      ? [
          {
            ...ofContainers,
            detail: releasedByUser(plan)
              ? `No container of the app exists on the server. ${redeploy(plan)}`
              : "No container of the app exists on the server; the deploy workflow starts them on its next run.",
          },
        ]
      : [];
  }
  const out: HostDifference[] = [];
  const status = componentStatus(plan, serviceContainers(plan.app.name, containers), server);
  const ofComponents = { ...app, title: "The app's components" };
  if (deployed) {
    for (const { service, what, containers: count } of status.components) {
      if (count > 0) continue;
      if (gameMigrating && gameServices.has(service)) continue;
      out.push({
        ...ofComponents,
        detail: `${upperFirst(what)} (${service}) is in opscrew/plan.yaml but has no container on the server. ${startsComponents(plan)}`,
      });
    }
  }
  for (const service of status.others) {
    if (gameMigrating && gameServices.has(service)) continue;
    out.push({
      ...ofComponents,
      detail: `${service} runs on the server but is not a component in opscrew/plan.yaml any more (turned off or removed there): the next deploy removes it.`,
    });
  }
  const oneShot = oneShotServices(plan);
  // The autoscaler stops and starts the copies it scales itself (100); its status says which.
  const scaled = new Set((plan.scaling?.workerAutoscale?.workers ?? []).map((w) => w.worker));
  if (plan.scaling?.autoscale?.statelessCopies.includes(server)) scaled.add("app");
  const stopped = containers
    .filter((c) => {
      const svc = containerService(plan.app.name, c.name) ?? "";
      return (
        !c.running &&
        !scaled.has(svc) &&
        !oneShot.has(svc) &&
        !(gameMigrating && gameServices.has(svc))
      );
    })
    .map((c) => c.name);
  if (stopped.length > 0) {
    // Docker starts the app again when it ends by itself: someone stopped this one.
    const start = stopped.some((name) => containerService(plan.app.name, name) === "app")
      ? ` Start the app with \`opscrew start${namedEnvironmentFlag(plan)}\`.`
      : "";
    out.push({
      ...ofContainers,
      detail: `${listText(stopped)} ${stopped.length === 1 ? "is" : "are"} stopped.${start}`,
    });
  }
  if (status.onEdgeNetwork !== undefined && status.onEdgeNetwork.length > 0) {
    out.push({
      ...ofContainers,
      detail: `${listText(status.onEdgeNetwork)} ${status.onEdgeNetwork.length === 1 ? "is" : "are"} still attached to the shared edge network (${EDGE_PROJECT}) instead of only the app's internal network. ${redeploy(plan)}`,
    });
  }
  const proxyStopped = stopped.some(
    (name) => containerService(plan.app.name, name) === APP_KAMAL_PROXY_SERVICE,
  );
  if (status.missingAppProxy === true && !proxyStopped) {
    out.push({
      ...ofContainers,
      detail: `The app's proxy (${APP_KAMAL_PROXY_SERVICE}) is not running on the server. ${redeploy(plan)}`,
    });
  }
  if (
    status.missingCanaryFront === true &&
    !stopped.some((name) => containerService(plan.app.name, name) === CANARY_FRONT_SERVICE)
  ) {
    out.push({
      ...ofContainers,
      detail: `The container that gives the load balancer's visitors their share of a canary (${CANARY_FRONT_SERVICE}) is not running on the server, so the load balancer sends nobody there. ${redeploy(plan)}`,
    });
  }
  return out;
}

/**
 * Every difference between the inspected server and what OpsCrew set up: OpsCrew's host record,
 * each step of the setup plan `setup` (planned from the same facts and the desired state) that is
 * not in place, ufw rules and default policies changed since OpsCrew's setup (from its record),
 * OpsCrew's runtime files of the app (with `app.runtimeFiles`), the plan's findings (a blocked
 * step always has one), and the app's containers. Only `app`'s own parts and the shared ones are
 * compared; other OpsCrew apps on the server are theirs to check.
 * `applied` (the last setup plan the user approved) tells a change of Cloudflare's IP ranges from
 * a filter someone changed on the server. Pure; holds no secret and no address.
 */
export function hostDifferences(
  facts: HostFacts,
  setup: HostPlan,
  app: {
    name: string;
    deployed: boolean;
    /** Whether it has a website, which its web ports and web filter are described by. */
    web: boolean;
    /** What OpsCrew renders now for the app folder ({@link expectedRuntimeFiles}); unset skips. */
    runtimeFiles?: ExpectedRuntimeFiles;
    /** The plan, to compare the app's containers with its components; unset skips them. */
    plan?: DeployPlan;
  },
  applied?: HostPlan,
): HostDifference[] {
  const out: HostDifference[] = [];
  const record = {
    area: "record" as const,
    title: "OpsCrew's record of its changes (/etc/opscrew/host.json)",
    restoredByProvision: false,
  };
  if (facts.recordDamaged) {
    out.push({
      ...record,
      detail: "is damaged, so `opscrew destroy --undo-host` cannot tell what to put back.",
    });
  } else if (facts.record === null) {
    out.push({
      ...record,
      detail: "is missing, so `opscrew destroy --undo-host` cannot tell what to put back.",
    });
  } else if (!facts.record.apps.includes(app.name)) {
    out.push({ ...record, detail: `does not list the OpsCrew app "${app.name}".` });
  }
  const gameMigrating = app.plan !== undefined && hasGameMigration(app.plan);
  for (const step of setup.steps) {
    if (
      gameMigrating &&
      (step.id === "game-agent" || step.id === "linuxgsm" || step.id === "game-migrate")
    ) {
      continue;
    }
    if (isTuningStep(step)) {
      if (facts.tuning === undefined || step.state === "blocked") continue;
      for (const item of tuningDifferences(facts.tuning, app.name, tuningWishes(step))) {
        const { detail, restored: restoredByProvision } = item;
        out.push({ area: "sysctl", title: TUNING_TITLE, detail, restoredByProvision });
      }
      continue;
    }
    const ufwSince = step.id === "ufw" ? ufwSinceSetup(facts, step) : [];
    if (step.state === "change") {
      const details = stepDetails(facts, step, app.name, app.web, applied);
      // A default policy OpsCrew set (and the setup plan sets again) is told by ufwSince.
      const shown =
        details.length > 0 || ufwSince.length > 0
          ? details
          : [step.reason ?? "differs from OpsCrew's setup."];
      // A step of provision's host plan: provision puts these back.
      for (const detail of shown) {
        out.push({ area: step.id, title: AREA_TITLES[step.id], detail, restoredByProvision: true });
      }
    }
    // Changes since OpsCrew's setup, from its record, whatever the step's state.
    for (const change of ufwSince) out.push({ area: "ufw", title: AREA_TITLES.ufw, ...change });
    if (step.id === "app-dirs" && app.runtimeFiles !== undefined) {
      for (const detail of runtimeFileDetails(
        facts,
        app.name,
        app.runtimeFiles,
        app.deployed,
        app.plan,
      )) {
        out.push({ area: "app", title: RUNTIME_FILES_TITLE, detail, restoredByProvision: false });
      }
    }
  }
  // What stops provision: it changes nothing on the server until these are fixed.
  for (const finding of setup.findings) {
    out.push({
      area: "server",
      title: "What OpsCrew found",
      detail: `${finding.message} ${finding.hint}`,
      restoredByProvision: false,
    });
  }
  if (app.plan !== undefined) {
    const containers = facts.containers.filter((container) => container.project === app.name);
    out.push(...containerDifferences(app.plan, containers, app.deployed));
  }
  return out;
}

/** What OpsCrew renders now for the app's folder on a server the user owns. */
async function ownRuntimeFiles(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Pick<Parameters<typeof ownHostDrift>[2], "cloudflare" | "serverAgent">,
): Promise<ExpectedRuntimeFiles> {
  const contactEmail = (await readRequirements(deps))?.contactEmail;
  const ranges = await siteRanges(deps, plan, options.cloudflare);
  const rendered = expectedRuntimeFiles(
    plan,
    {
      opscrewVersion: deps.version,
      serverAgent: options.serverAgent,
      ...(contactEmail ? { acmeEmail: contactEmail } : {}),
      ...siteContext(
        (await recordedEdge(deps, plan)).edge,
        ranges === "unreadable" ? undefined : ranges,
      ),
    },
    await committedText(deps.paths.root, [renderCompose(plan).path]),
  );
  // Without Cloudflare's current ranges the site cannot be rendered as provision would.
  const { site: _site, ...withoutSite } = rendered.rendered;
  return ranges === "unreadable" ? { ...rendered, rendered: withoutSite } : rendered;
}

/**
 * `plan` as its server can be compared: without the scheduled restore drills when the file with
 * their values is encrypted, which `note` says. Their step then only looks like one to remove, so
 * the caller leaves it out.
 */
async function comparablePlan(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<{ plan: DeployPlan; note?: string }> {
  const { snapshots } = plan;
  if (snapshots?.drills?.schedule === undefined) return { plan };
  const text = await readTextIfExists(join(deps.paths.root, PREVIEW_VALUES_FILE));
  const encrypted = text === undefined ? undefined : encryptedValues(PREVIEW_VALUES_FILE, text);
  if (encrypted === undefined) return { plan };
  const { schedule: _, ...drills } = snapshots.drills;
  return {
    plan: { ...plan, snapshots: { ...snapshots, drills } },
    note: `OpsCrew could not compare the scheduled restore drills on the server: ${PREVIEW_VALUES_FILE}, which holds their values, is encrypted with ${encrypted.tool}, and OpsCrew can't decrypt it. Write the test values there as plain NAME=value lines, keep that file out of Git, then run \`opscrew drift\` again.`,
  };
}

/**
 * Host drift of a server the user owns: connects with the pinned host key (`connectOwnServer`;
 * `--host-key` on the first connection from this computer), inspects the server read-only and
 * compares it with OpsCrew's host record and with the setup the plan describes (the same desired
 * state provision plans from, and the password-login choice of the last applied host plan). A
 * server at home is read as provision reads it ({@link driftHome}), its updater's token left as the
 * server has it. Never changes the server; the inspection is audited without the address. A second
 * app on a server OpsCrew created (`target.shares`) is compared with its own steps only, against
 * the first app's plan read from its folder (without it, {@link firstAppAway}), and has no host
 * record.
 */
export async function ownHostDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: {
    own?: OwnServerServices;
    hostKey?: string;
    tunnelId?: string;
    /** Reads Cloudflare's current IP ranges (default: Cloudflare's public endpoint). */
    cloudflare?: Pick<CloudflareApi, "getIpRanges"> | null;
    /** OpsCrew's agent as the deployment files are rendered (`previewServerAgent`). */
    serverAgent?: RuntimeContext["serverAgent"];
  },
): Promise<HostDrift> {
  const deployPublicKey = await readDeployPublicKey(
    deps,
    "cannot compare your server with its setup",
  );
  const { session, facts } = await connectAndInspectOwnServer(deps, {
    hostKey: options.hostKey,
    services: options.own,
    detail: "drift check",
  });
  const setup = await lastHostSetup(deps, plan);
  const passwordLogins = passwordLoginChoice(setup, facts);
  const tunnelId = options.tunnelId ?? tunnelOf(facts, plan.app.name).tunnelId ?? undefined;
  const webSources = await driftWebSources(deps, plan, options.cloudflare, setup, facts);
  const target = ownTarget(plan);
  // The server's runner as provision plans it (the repository's check is provision's).
  const runner =
    plan.environment?.runner === "server"
      ? serverRunner(
          plan,
          { arch: target.arch, host: session.connection.host },
          await runnerPlace(deps),
        )
      : undefined;
  const fileKey =
    runner === undefined
      ? undefined
      : await runnerKey(deps, plan, {
          arch: target.arch,
          found: facts.runners.find(({ app }) => app === plan.app.name),
        });
  const home = homeMode(plan)
    ? await driftHome(deps, plan, { session, facts, host: options.own?.host })
    : undefined;
  const comparable = await comparablePlan(deps, plan);
  const away = await firstAppAway(deps, plan);
  const desired = await desiredHost(
    deps,
    {
      session,
      facts,
      target,
      ...(webSources !== undefined ? { webSources } : {}),
      ...(runner !== undefined ? { runner } : {}),
      ...(fileKey !== undefined ? { runnerKey: fileKey } : {}),
      ...(home !== undefined ? { home } : {}),
      ...(away === undefined ? {} : { firstHost: away.host }),
    },
    {
      plan: comparable.plan,
      deployPublicKey,
      ...(tunnelId !== undefined ? { tunnelId } : {}),
      ...(passwordLogins !== undefined ? { passwordLogins } : {}),
    },
  );
  // A mail server has no runtime files or containers of OpsCrew's.
  const runtimeFiles =
    plan.mailServer === undefined ? await ownRuntimeFiles(deps, plan, options) : undefined;
  const differences = hostDifferences(
    facts,
    // Its findings say what stops `opscrew provision`, which puts the setup back.
    planHost(facts, desired, "opscrew provision", hostPlanOptions(plan)),
    {
      name: plan.app.name,
      deployed: plan.deployment.firstDeployAt !== undefined,
      // mailcow's own web pages are no website OpsCrew serves.
      web: plan.mailServer === undefined && servesWeb(plan),
      ...(runtimeFiles === undefined ? {} : { runtimeFiles, plan }),
    },
    setup,
  );
  const notes = [comparable.note, away?.note].filter((note) => note !== undefined);
  // A second app's server is one OpsCrew created: cloud-init set it up, and it keeps no host
  // record (/etc/opscrew/host.json) to compare.
  return {
    differences: differences.filter(
      ({ area }) =>
        (sharesOf(plan) === undefined || area !== "record") &&
        (comparable.note === undefined || area !== "drills"),
    ),
    ...(notes.length === 0 ? {} : { notes }),
  };
}

/**
 * A second app's first app when its folder isn't on this computer, as in CI (#783): only its name,
 * which this app's own parts on the server are compared with, and `note` says what that leaves out.
 */
async function firstAppAway(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<{ host: FirstAppHost; note: string } | undefined> {
  const app = sharesOf(plan)?.app;
  const ref = app === undefined ? undefined : await readShares(deps.paths);
  if (app === undefined || ref === undefined || "facts" in ref || hasFirstAppFolder(ref)) {
    return undefined;
  }
  return {
    // No web and no ports: it claims nothing this app's hostnames or ports could be compared with.
    host: { app, hostnames: [], access: "public", memoryMb: 1, web: false },
    note: `OpsCrew compared only this app's own parts on the server of "${app}". The folder of "${app}" isn't on this computer, so OpsCrew did not check that this app's hostnames and ports still fit beside that app's: run \`opscrew drift\` on a computer that has that folder for that.`,
  };
}

/**
 * Stands in for the zone of an address updater whose config the server no longer has: the step
 * then differs whatever the zone, so this id is never compared with one.
 */
const UNKNOWN_ZONE_ID = "0".repeat(32);

/**
 * What drift reads of a server at home, as provision's `prepareHome` does without a zone and
 * read-only: the home's network (a proxied app's addresses registered with the redactor first),
 * SSH's sources from `.opscrew/server.json` and, with the DNS on Cloudflare, the address updater
 * as the server has it: its zone from its config, and its token left as it is
 * (`OPSCREW_DNS_UPDATER_TOKEN` is never read).
 * @throws OpsCrewError when this computer doesn't know SSH's sources at home.
 */
async function driftHome(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: { session: OwnServerSession; facts: HostFacts; host: OwnServerServices["host"] },
): Promise<Pick<OwnHomeRun, "sshFrom" | "updater">> {
  const { session, facts } = input;
  await readHomeNetwork(deps, session, {
    host: input.host,
    proxied: plan.dns.provider === "cloudflare" && plan.dns.proxied,
    detail: "drift check",
  });
  const sshFrom = session.connection.home?.sshFrom;
  if (sshFrom === undefined) {
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    throw sshSourcesUnknown(
      flags,
      "opscrew drift",
      ", so it can't compare your server with its setup.",
    );
  }
  const name = addressUpdaterName(plan);
  const updater =
    name !== undefined
      ? {
          zoneId:
            facts.dnsUpdaters?.find((item) => item.app === plan.app.name)?.config?.zoneId ??
            UNKNOWN_ZONE_ID,
          name,
        }
      : undefined;
  return { sshFrom: [...sshFrom], ...(updater !== undefined ? { updater } : {}) };
}

/**
 * How the app's components on a server OpsCrew created (Hetzner, DigitalOcean) differ from the
 * plan (FR-1331), read as `opscrew status` reads them: `docker ps` as the deploy user. When the
 * server cannot be read, a note in `notes` says why and the rest of the report stands.
 */
export async function serverComponentDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ComponentStatusOptions["services"],
  notes: string[],
): Promise<HostDrift | undefined> {
  try {
    const containers = await readServerContainers(deps, plan, { services });
    return { differences: containerDifferences(plan, containers, true) };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    notes.push(`OpsCrew could not compare the app's components on the server. ${errorText(error)}`);
    return undefined;
  }
}

/**
 * How the server's runner on a server OpsCrew created differs from what provision sets up
 * (FR-1530), read over SSH as deploy as provision reads it (`cloudRunnerPlan`): each change its
 * runner host plan would make. `undefined` on GitHub's machines (the server is not read), or,
 * with a note in `notes`, when the server cannot be read.
 */
export async function cloudRunnerDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: CloudRunnerServices,
  notes: string[],
): Promise<HostDifference[] | undefined> {
  if (plan.environment?.runner !== "server") return undefined;
  const cannot = "OpsCrew could not compare the server's runner.";
  try {
    // The repository as provision registers the runner with (the repository's check is provision's).
    const comparable = await comparablePlan(deps, plan);
    const planned = await cloudRunnerPlan(deps, comparable.plan, services, () => runnerPlace(deps));
    if (planned === undefined) {
      notes.push(
        `${cannot} This computer does not know the server's address or has no deploy key; run \`opscrew drift\` on the computer that created the server.`,
      );
      return undefined;
    }
    if (comparable.note !== undefined) notes.push(comparable.note);
    return planned.plan.steps
      .filter((step) => step.state === "change")
      .filter((step) => comparable.note === undefined || step.id !== "drills")
      .map((step) => ({
        area: step.id,
        title: AREA_TITLES[step.id],
        detail: step.reason ?? "differs from OpsCrew's setup.",
        restoredByProvision: true,
      }));
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    notes.push(`${cannot} ${errorText(error)}`);
    return undefined;
  }
}

/**
 * Cloudflare's current IP ranges for the app's site, as provision passes them (any app with a
 * domain on Cloudflare); `undefined` without one. When they cannot be read the site is not
 * compared, and a warning says so (`unreadable`).
 */
async function siteRanges(
  deps: PhaseDeps,
  plan: DeployPlan,
  cloudflare: Pick<CloudflareApi, "getIpRanges"> | null | undefined,
): Promise<{ ipv4: string[]; ipv6: string[] } | "unreadable" | undefined> {
  if (plan.dns.provider !== "cloudflare" || plan.dns.domain === undefined) return undefined;
  const client = cloudflare ?? new CloudflareClient({ fetch: deps.fetch, version: deps.version });
  try {
    return await client.getIpRanges();
  } catch {
    deps.reporter.warn(
      "OpsCrew could not read Cloudflare's current IP ranges, so it did not compare the app's site on the server with what OpsCrew renders. Run `opscrew drift` again when Cloudflare's API is reachable.",
    );
    return "unreadable";
  }
}

/**
 * Served directly behind Cloudflare's proxy: Cloudflare's current ranges, so a change of
 * Cloudflare's list shows as drift. When they cannot be read, the comparison uses the ranges of
 * the last applied host plan (or OpsCrew's chain on the server) and says so, instead of reporting
 * a difference nobody made; with neither, the error that Cloudflare could not be read stops.
 */
async function driftWebSources(
  deps: PhaseDeps,
  plan: DeployPlan,
  cloudflare: Pick<CloudflareApi, "getIpRanges"> | null | undefined,
  setup: HostPlan | undefined,
  facts: HostFacts,
): Promise<OwnWebSources | undefined> {
  if (!ownWebFromCloudflare(plan)) return undefined;
  try {
    return await ownWebSources(deps, plan, cloudflare);
  } catch (error) {
    const last = setup?.steps.find((step) => step.id === "web-filter");
    const known = filterRanges(last) ?? facts.webFilter.rules4.chain?.sources ?? [];
    // Over IPv6 the server holds only a hash of its table: the last provision's ranges, or none.
    const ipv6 = homeIpv6Proxied(plan) ? (filterRanges(last, "ipv6") ?? []) : undefined;
    if (known.length === 0 || ipv6?.length === 0) throw error;
    deps.reporter.warn(
      "OpsCrew could not read Cloudflare's current IP ranges, so it compared the web filter with the ranges of the last provision. Run `opscrew drift` again when Cloudflare's API is reachable to see whether Cloudflare's list changed.",
    );
    return { ipv4: known, ...(ipv6 !== undefined ? { ipv6 } : {}) };
  }
}
