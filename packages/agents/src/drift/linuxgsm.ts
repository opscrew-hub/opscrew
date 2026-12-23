/**
 * Drift of a bare-metal LinuxGSM game server (feature 082, #398), read-only: its user, folders,
 * pinned `linuxgsm.sh`, systemd unit and native agent on the app's server, read as provision reads
 * them and compared with the host plan provision would apply. A Docker game server is checked for
 * a bare-metal service an earlier `runtime: linuxgsm` left there, which provision removes.
 */
import {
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
  linuxGsmTmuxDir,
  linuxGsmUnitName,
  linuxGsmUnitPath,
  linuxGsmUser,
  probePrivilege,
} from "@opscrew/connector-ssh-host";
import { errorText } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, isCloudTarget, linuxGsmOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { hasGameMigration } from "../game-migrate";
import { cloudLinuxGsmPlan } from "../provision/linuxgsm";
import { sharesOf } from "../provision/own";
import { loginShell } from "../shared/servers";
import type { ComponentStatusOptions } from "../status/run";
import { AREA_TITLES, type HostDifference } from "./host";

const PLAN = "opscrew/plan.yaml";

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
  return out.length > 0 ? out : [`differs from ${PLAN}.`];
}

/**
 * What provision's bare-metal LinuxGSM host plan would change on a server that has `current`: the
 * game server's install (with its native agent) for `runtime: linuxgsm`, or the removal of a
 * service a Docker game server's server still has. Provision puts each back.
 */
export function linuxGsmDifferences(plan: DeployPlan, current: LinuxGsmFacts): HostDifference[] {
  // Feature 092 (FR-9270): during an active runtime migration, drift proposes no game step changes.
  if (hasGameMigration(plan)) return [];
  const enabled = linuxGsmOf(plan) !== undefined;
  if (!enabled && !linuxGsmInstalled(current)) return [];
  const host = cloudLinuxGsmPlan(plan, current, { removing: !enabled });
  return (host?.steps ?? [])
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
}

/**
 * Checks the bare-metal LinuxGSM game server on the app's server (a server the user owns as root
 * or with passwordless sudo, one OpsCrew created as deploy through Docker), read-only, for a game
 * server's environment. When the server of a LinuxGSM game server cannot be read, a note in `notes`
 * says why and the rest of the report stands.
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
  // A second app's server is the first app's, and provision installs no LinuxGSM there.
  if (sharesOf(plan) !== undefined) return [];
  if (plan.target.provider !== "own" && !isCloudTarget(plan.target)) return [];
  const cannot = "OpsCrew could not compare the bare-metal LinuxGSM game server on the server.";
  try {
    const { remote, login } = await loginShell(
      deps,
      plan,
      APP_SERVER,
      services?.remote === undefined ? {} : { remote: services.remote },
    );
    const probed: HostPrivilege | "sudo-password" | "none" = login.own
      ? await probePrivilege(remote)
      : "docker";
    if (probed === "sudo-password" || probed === "none") {
      if (lgsm !== undefined) {
        notes.push(`${cannot} Its login is not root and has no passwordless sudo.`);
      }
      return [];
    }
    const current = await inspectLinuxGsm(
      remote,
      plan.app.name,
      lgsm?.serverScript,
      probed,
      probed === "docker" ? IMAGES.caddy.ref : undefined,
    );
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "inspect bare-metal LinuxGSM runtime state on the server (read-only)",
      target: "server",
      decision: "allow",
    });
    return linuxGsmDifferences(plan, current);
  } catch (error) {
    // A Docker game server's server is only checked for leftovers: other checks say it's unreachable.
    if (lgsm !== undefined) notes.push(`${cannot} ${errorText(error)}`);
    return [];
  }
}
