/**
 * Drift of a bare-metal LinuxGSM game server (feature 082, #398), read-only: its user, folders,
 * pinned `linuxgsm.sh`, systemd unit and native agent on the app's server, read as provision reads
 * them and compared with the host plan provision would apply. A Docker game server is checked for
 * a bare-metal service an earlier `runtime: linuxgsm` left there, which provision removes. So is a
 * second app's game, on the server OpsCrew created for its first app (feature 094).
 */
import {
  BEDROCK_PUBLIC_IP_HELPER_STAT,
  bedrockPublicIpHelperPath,
  type DesiredStartScript,
  type HostPrivilege,
  type HostStep,
  inspectLinuxGsm,
  JOURNAL_HELPER_STAT,
  JOURNAL_SUDOERS_STAT,
  type LinuxGsmFacts,
  linuxGsmEnvPath,
  linuxGsmHomeDir,
  linuxGsmInstalled,
  linuxGsmJournalHelperPath,
  linuxGsmJournalSudoersPath,
  linuxGsmPortsHelperPath,
  linuxGsmTmuxDir,
  linuxGsmUnitName,
  linuxGsmUnitPath,
  linuxGsmUser,
  probePrivilege,
  startScriptHelperPath,
} from "@opscrew/connector-ssh-host";
import { errorText, listText } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  gameNeedsSteamLogin,
  isCloudTarget,
  linuxGsmFirstPassword,
  linuxGsmOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { hasGameMigration } from "../game-migrate";
import { knownSteamLogin } from "../game-steam/login";
import { cloudLinuxGsmPlan, linuxGsmPortsOf } from "../provision/linuxgsm";
import { sharesOf } from "../provision/own";
import { readStartScript } from "../provision/start-script";
import { SECOND_APP_ROOT_IMAGE } from "../shared/own-server";
import { loginShell } from "../shared/servers";
import type { ComponentStatusOptions } from "../status/run";
import { AREA_TITLES, type HostDifference } from "./host";
import { namedDifferences } from "./servers";

const PLAN = "opscrew/plan.yaml";

/** The files a `linuxgsm` step's `portFiles` names, each once. */
function portFileNames(portFiles: string): string[] {
  const files = JSON.parse(portFiles) as { file: string }[];
  return [...new Set(files.map((item) => item.file))];
}

/**
 * What differs of the game's ports (feature 094) from the LinuxGSM `step`: its settings in
 * LinuxGSM's config, the ones in its own config files with the helper that writes them, and, on a
 * server OpsCrew created, its rules in ufw.
 */
function portDetails(app: string, step: HostStep, current: LinuxGsmFacts): string[] {
  const { portVariables, portFiles, portsHelperSha256, ufwPublicPorts } = step.params;
  const out: string[] = [];
  if (typeof portVariables === "string" && current.portsBlock !== "in-place") {
    out.push(
      `The game's port settings in ${String(step.params.serverScript)}.cfg differ from ${PLAN}, which gives ${listText(portVariables.split(" "))}.`,
    );
  }
  if (typeof portFiles === "string") {
    if (current.portsHelperSha256 !== portsHelperSha256 || current.portsHelperStat !== "0:0:755") {
      out.push(
        `The helper that writes the game's ports in its config files (${linuxGsmPortsHelperPath(app)}) is missing, changed, or not root's with mode 755.`,
      );
    }
    if (current.portsFiles === "change") {
      out.push(
        `The game's ports in its own config files (${listText(portFileNames(portFiles))}) differ from ${PLAN}.`,
      );
    } else if (current.portsFiles === "unknown") {
      out.push(
        `OpsCrew could not check the game's ports in its own config files (${listText(portFileNames(portFiles))}).`,
      );
    }
  }
  if (typeof ufwPublicPorts === "string") {
    const wanted = ufwPublicPorts.split(" ").filter((port) => port !== "");
    const closed = wanted.filter((port) => current.ufwOpen?.includes(port) !== true);
    const stale = (current.ufwOwn ?? []).filter((port) => !wanted.includes(port));
    if (closed.length > 0) {
      out.push(
        `The server's firewall (ufw) doesn't allow the game's public ${closed.length === 1 ? "port" : "ports"} ${listText(closed)}, so players can't connect there.`,
      );
    }
    if (stale.length > 0) {
      out.push(
        `The server's firewall (ufw) still allows ${listText(stale)} for this game, which ${PLAN} no longer lists.`,
      );
    }
  }
  return out;
}

/** What differs of the game's start script (issue #609) from the LinuxGSM `step`. */
function startScriptDetails(app: string, step: HostStep, current: LinuxGsmFacts): string[] {
  const { startScript, startScriptHelperSha256, startScriptRelease, removeStartScript } =
    step.params;
  const helper = startScriptHelperPath(app);
  if (removeStartScript === true) {
    return [`The start script an earlier plan approved (${helper}) is still on the server.`];
  }
  if (typeof startScript !== "string") return [];
  if (current.startScriptHelperSha256 !== startScriptHelperSha256) {
    return [
      `The game's start script ${startScript} in this commit is not the one approved for the server, or its check (${helper}) is missing or changed. Until you approve it with provision, the server goes on with the last approved script and its files, if it has them.`,
    ];
  }
  if (startScriptRelease !== undefined) {
    return [
      `The files on the server lack the approved start script ${startScript} or a file it reads, so the game does not start again. A deploy of this commit, or provision, puts them there.`,
    ];
  }
  return current.startScriptHelperStat === "0:0:755" && current.startScriptStateStat === "0:0:755"
    ? []
    : [`The start script's check ${helper} or its folder is not root's with mode 755.`];
}

/** What differs of the Bedrock public-IP helper (issue #651) from the LinuxGSM `step`. */
function bedrockPublicIpDetails(app: string, step: HostStep, current: LinuxGsmFacts): string[] {
  const { bedrockPublicIpHelperSha256 } = step.params;
  if (typeof bedrockPublicIpHelperSha256 !== "string") return [];
  const helper = bedrockPublicIpHelperPath(app);
  if (
    current.bedrockPublicIpHelperSha256 !== bedrockPublicIpHelperSha256 ||
    current.bedrockPublicIpHelperStat !== BEDROCK_PUBLIC_IP_HELPER_STAT
  ) {
    return [
      `The Bedrock public-IP helper ${helper} is missing, changed, or not root's with mode 755.`,
    ];
  }
  return [];
}

/** Why provision would apply the LinuxGSM `step`, from what the server has (`current`). */
function linuxGsmDetails(plan: DeployPlan, step: HostStep, current: LinuxGsmFacts): string[] {
  const app = plan.app.name;
  const unit = linuxGsmUnitName(app);
  if (step.params.remove === true) {
    return [
      `The bare-metal LinuxGSM service of "${app}" (${unit}) or its agent files are still on the server, though ${PLAN} no longer runs the game with LinuxGSM.`,
    ];
  }
  const user = linuxGsmUser(app);
  const home = linuxGsmHomeDir(app);
  const out: string[] = [];
  if (!current.userPresent) out.push(`Its user ${user} is missing.`);
  if (current.userIds !== undefined && current.homeStat !== `${current.userIds}:750`) {
    out.push(`The folder ${home} is missing, or not ${user}'s with mode 750.`);
  }
  if (current.userIds !== undefined && current.tmuxDirStat !== `${current.userIds}:700`) {
    out.push(`The folder ${linuxGsmTmuxDir(app)} is missing, or not ${user}'s with mode 700.`);
  }
  if (current.linuxgsmSha256 !== step.params.linuxgsmSha256) {
    out.push(`${home}/linuxgsm.sh is missing or differs from the pinned LinuxGSM release.`);
  }
  if (!current.serverScriptPresent || current.gameFilesPresent !== true) {
    out.push(
      `The game's LinuxGSM script (${String(step.params.serverScript)}) or its installed files are missing.`,
    );
  }
  if (current.unitSha256 !== step.params.unitSha256) {
    out.push(`The systemd unit ${linuxGsmUnitPath(app)} is missing or differs from ${PLAN}.`);
  }
  if (
    current.journalHelperSha256 !== step.params.journalHelperSha256 ||
    current.journalSudoersSha256 !== step.params.journalSudoersSha256
  ) {
    out.push(
      `The read-only journal helper ${linuxGsmJournalHelperPath(app)} that \`opscrew logs\` runs, or its sudoers rule ${linuxGsmJournalSudoersPath(app)}, is missing or differs from ${PLAN}.`,
    );
  } else if (
    current.journalHelperStat !== JOURNAL_HELPER_STAT ||
    current.journalSudoersStat !== JOURNAL_SUDOERS_STAT
  ) {
    out.push(
      `The read-only journal helper ${linuxGsmJournalHelperPath(app)} is not root's with mode 755, or its sudoers rule ${linuxGsmJournalSudoersPath(app)} is not root's with mode 440.`,
    );
  }
  if (current.unitEnabled !== true) out.push(`The service ${unit} does not start at boot.`);
  if (current.unitFailed === true) out.push(`The service ${unit} failed.`);
  if (current.unitReloadDue === true) {
    out.push(`systemd hasn't read the newest files of the service ${unit} yet.`);
  }
  if (current.envPresent === true) {
    out.push(`The environment file an older version created (${linuxGsmEnvPath(app)}) is there.`);
  }
  if (
    step.params.separateAgent !== true &&
    (current.sudoersSha256 !== undefined ||
      current.updateHelperSha256 !== undefined ||
      current.sendHelperSha256 !== undefined)
  ) {
    out.push("The sudoers rule or helpers of an older game agent are still there.");
  }
  if (step.params.steamLogin === "written") {
    out.push(
      current.steamLogin === "absent"
        ? "The game's Steam login isn't on the server."
        : "The game's Steam login on the server differs from the one set on this computer (OPSCREW_GAME_STEAM_USER and OPSCREW_GAME_STEAM_PASSWORD), or others can read its file.",
    );
  }
  if (current.firstPassword === "preset" || current.firstPassword === "empty") {
    out.push(
      `The game's ${linuxGsmFirstPassword(String(step.params.serverScript))} is empty or the one LinuxGSM gives every server, so others can guess it.`,
    );
  }
  out.push(
    ...portDetails(app, step, current),
    ...startScriptDetails(app, step, current),
    ...bedrockPublicIpDetails(app, step, current),
  );
  return out.length > 0 ? out : [`differs from ${PLAN}.`];
}

/**
 * What provision's bare-metal LinuxGSM host plan would change on a server that has `current`: the
 * game server's install (with its native agent) for `runtime: linuxgsm`, or the removal of a
 * service a Docker game server's server still has. Provision puts each back. What blocks the plan,
 * such as a port setting in LinuxGSM's secrets file, is reported with its next step: provision
 * changes nothing on the server until it is fixed.
 */
export function linuxGsmDifferences(
  plan: DeployPlan,
  current: LinuxGsmFacts,
  startScript?: DesiredStartScript,
): HostDifference[] {
  // Feature 092 (FR-9270): during an active runtime migration, drift proposes no game step changes.
  if (hasGameMigration(plan)) return [];
  const enabled = linuxGsmOf(plan) !== undefined;
  if (!enabled && !linuxGsmInstalled(current)) return [];
  const host = cloudLinuxGsmPlan(plan, current, {
    removing: !enabled,
    ...(startScript === undefined ? {} : { startScript }),
  });
  const blocking: HostDifference[] = (host?.findings ?? []).map((finding) => ({
    area: "server",
    title: "What OpsCrew found",
    detail: `${finding.message} ${finding.hint}`,
    restoredByProvision: false,
  }));
  const changes: HostDifference[] = (host?.steps ?? [])
    .filter((step) => step.state === "change")
    .flatMap((step) =>
      step.id === "linuxgsm"
        ? linuxGsmDetails(plan, step, current).map((detail) => ({
            area: step.id,
            title: AREA_TITLES.linuxgsm,
            detail,
            restoredByProvision: true,
          }))
        : [
            {
              area: step.id,
              title: `The game server's action agent (opscrew-game-agent-${plan.app.name}.service)`,
              detail:
                step.params.remove === true
                  ? `is still on the server, though ${PLAN} no longer runs it.`
                  : `is missing, not running, or differs from ${PLAN}.`,
              restoredByProvision: true,
            },
          ],
    );
  return [...changes, ...blocking];
}

/**
 * Reads the bare-metal LinuxGSM state of the plan's game server, read-only and audited, with the
 * login the app's server has. Undefined when that login is neither root nor has passwordless sudo.
 */
export async function inspectGameHost(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ComponentStatusOptions["services"],
): Promise<LinuxGsmFacts | undefined> {
  const lgsm = linuxGsmOf(plan);
  const { remote, login } = await loginShell(
    deps,
    plan,
    APP_SERVER,
    services?.remote === undefined ? {} : { remote: services.remote },
  );
  // A second app's login is deploy, as the first app's: root only through Docker.
  const shared = sharesOf(plan) !== undefined;
  const probed: HostPrivilege | "sudo-password" | "none" =
    login.own && !shared ? await probePrivilege(remote) : "docker";
  if (probed === "sudo-password" || probed === "none") return undefined;
  const current = await inspectLinuxGsm(
    remote,
    plan.app.name,
    lgsm?.serverScript,
    probed,
    shared ? SECOND_APP_ROOT_IMAGE : probed === "docker" ? IMAGES.caddy.ref : undefined,
    // As provision reads them, so the ports are compared with the step's.
    lgsm === undefined ? undefined : linuxGsmPortsOf(plan),
    // Without the values on this computer, only whether the server has a login of OpsCrew's.
    gameNeedsSteamLogin(plan) ? ((await knownSteamLogin(deps, plan)) ?? "needed") : undefined,
  );
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect bare-metal LinuxGSM runtime state on the server (read-only)",
    target: "server",
    decision: "allow",
  });
  return current;
}

/**
 * Checks the bare-metal LinuxGSM game server on the app's server (a server the user owns as root
 * or with passwordless sudo; one OpsCrew created, a second app's too, as deploy through Docker),
 * read-only, for a game server's environment. When the server of a LinuxGSM game server cannot be
 * read, a note in `notes` says why and the rest of the report stands.
 */
export async function linuxGsmDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ComponentStatusOptions["services"],
  notes: string[],
): Promise<HostDifference[]> {
  if (hasGameMigration(plan)) return [];
  const lgsm = linuxGsmOf(plan);
  if (lgsm === undefined && plan.gameServer === undefined) return [];
  if (plan.target.provider !== "own" && !isCloudTarget(plan.target)) return [];
  const cannot = "OpsCrew could not compare the bare-metal LinuxGSM game server on the server.";
  try {
    const current = await inspectGameHost(deps, plan, services);
    if (current === undefined) {
      if (lgsm !== undefined) {
        notes.push(`${cannot} Its login is not root and has no passwordless sudo.`);
      }
      return [];
    }
    // With extra servers, each difference names the game host too (093).
    const startScript = await readStartScript(deps, plan);
    return namedDifferences(plan, APP_SERVER, linuxGsmDifferences(plan, current, startScript));
  } catch (error) {
    // A Docker game server's server is only checked for leftovers: other checks say it's unreachable.
    if (lgsm !== undefined) notes.push(`${cannot} ${errorText(error)}`);
    return [];
  }
}
