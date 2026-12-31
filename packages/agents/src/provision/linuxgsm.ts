/**
 * Root-owned host-plan installation and removal of the bare-metal LinuxGSM game-server runtime
 * on both cloud VPS servers and user-owned Linux servers (ADR 0043 bare-metal LinuxGSM amendment,
 * feature 082, issue #346).
 *
 * On cloud servers OpsCrew created, the `deploy` SSH user has no sudo but belongs to the `docker`
 * group (`privilege: "docker"` in `@opscrew/connector-ssh-host`, ADR 0022). On user-owned servers,
 * OpsCrew connects with root/sudo privilege directly. Both paths inspect state read-only, audit
 * the inspection, enforce game-server SecOps policies, and apply the SHA-256 hash-approved
 * `linuxgsm` host step using the commit- and SHA-256-pinned `TOOLS.linuxgsm`.
 */
import { join } from "node:path";
import {
  applyHostPlan,
  type DesiredLinuxGsmPorts,
  type DesiredStartScript,
  type HostPlan,
  type HostPrivilege,
  inspectLinuxGsm,
  type LinuxGsmFacts,
  linuxGsmConfigDir,
  linuxGsmHomeDir,
  linuxGsmInstalled,
  linuxGsmUnitName,
  planLinuxGsm,
  type SteamLogin,
} from "@opscrew/connector-ssh-host";
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import { listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  checkGameServerAgent,
  gameAgentApprovalNote,
  hasRemoteServices,
  IMAGES,
  renderGameAgentBounds,
  renderLinuxGsmPortsHelper,
  renderNativeGameAgentScript,
  TOOLS,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  gameNeedsSteamLogin,
  gameServerAgentOf,
  gameServerRuntimeOf,
  isCloudTarget,
  isMeshOnlyNetwork,
  isNativeGamePage,
  type LinuxGsmRconGame,
  linuxGsmFirstPassword,
  linuxGsmOf,
  linuxGsmPortSpecs,
  linuxGsmRconGame,
  publicAdminPortsOf,
} from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";
import type { PhaseDeps } from "../context";
import { adminPageApprovalNotes } from "../design/admin-pages";
import { MIGRATE_COMMAND } from "../game-migrate/texts";
import { keepSteamLogin, requireSteamLogin } from "../game-steam/login";
import { planFile } from "../runners/words";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";
import { SECOND_APP_ROOT_IMAGE } from "../shared/own-server";
import { deployShell } from "../status/certificates";
import { firstPasswordNote } from "./first-password";
import { requireValidGameServerPolicies } from "./game-agent";
import { follows } from "./plan-steps";
import { otherReleaseWaitsNote, readStartScript, startScriptApprovalNote } from "./start-script";
import type { LaterPlan, ProvisionServices } from "./types";

/** Optional host adapter overrides for testing {@link applyCloudLinuxGsm} and {@link applyOwnLinuxGsm}. */
export interface CloudLinuxGsmHost {
  inspect?: (
    remote: RemoteExec,
    app: string,
    serverScript?: string,
    ports?: DesiredLinuxGsmPorts,
    steamLogin?: SteamLogin,
  ) => Promise<LinuxGsmFacts>;
  apply?: HostAdapterApi["apply"];
}

/**
 * True when the environment's committed `plan.yaml` (`HEAD:<planFile>`, falling back to the
 * working copy only when not in a git checkout with `HEAD`) declared `runtime: linuxgsm`.
 * Reading `HEAD` keeps removal running when switching back to `runtime: docker` or removing
 * `gameServer` before `opscrew provision`. A Docker game server is also checked on the server
 * itself (`probe` in {@link applyLinuxGsmOnRemote}), for a change the history no longer shows.
 */
function planTextHasLinuxGsm(text: string): boolean {
  try {
    const parsed = parseYaml(text) as { gameServer?: { runtime?: unknown } } | null;
    return parsed?.gameServer?.runtime === "linuxgsm";
  } catch {
    return false;
  }
}

export async function committedHasLinuxGsm(
  root: string,
  plan: DeployPlan,
  runner?: Pick<PhaseDeps["runner"], "run">,
): Promise<boolean> {
  const relPath = planFile(plan);
  if (runner !== undefined) {
    try {
      const res = await runner.run("git", ["show", `HEAD:${relPath}`], { cwd: root });
      if (res.exitCode === 0) return planTextHasLinuxGsm(res.stdout);
    } catch {
      // Fall back to on-disk plan.yaml when not inside a git checkout with HEAD.
    }
  }
  const text = await readTextIfExists(join(root, relPath));
  return text !== undefined && planTextHasLinuxGsm(text);
}

/**
 * What stays when `plan` drops the RCON that the agent on the server has (`current`), and its own
 * agent has no controls mode left to empty the password in the game's config (feature 091, spec
 * FR-9113): shown with the approval, never part of the host plan or its hash. `undefined` in every
 * other case.
 */
export function droppedRconNote(
  plan: DeployPlan,
  current: Pick<LinuxGsmFacts, "nativeAgentRcon">,
): string | undefined {
  if (current.nativeAgentRcon !== true) return undefined;
  const agent = gameServerAgentOf(plan);
  if (linuxGsmOf(plan) === undefined || agent?.rcon !== undefined) return undefined;
  const game = linuxGsmRconGame(linuxGsmOf(plan)?.serverScript);
  if (game?.token === true) {
    return "Note: this plan no longer has gameServer.agent.rcon. OpsCrew takes the token of the game's console out of the agent's credentials file, but the token works until you end it: run server.InvalidateAPITokens in the game's own console, which ends every token. The game's API itself stays on the game's port.";
  }
  const empties =
    agent?.controls !== undefined &&
    agent.allowedActions.some((action) => action === "config-edit" || action === "world-backup");
  if (empties) return undefined;
  const script = linuxGsmOf(plan)?.serverScript;
  // LinuxGSM starts these games with RCON always, and with its public password without the block.
  if (game !== undefined && script !== undefined && linuxGsmFirstPassword(script) !== undefined) {
    const file = `${linuxGsmConfigDir(plan.app.name, script)}/secrets-${script}.cfg`;
    return `Note: this plan no longer has gameServer.agent.rcon. OpsCrew takes the RCON password out of the agent's credentials file, but LinuxGSM always starts this game with RCON on, with its last password. Leave OpsCrew's block at the end of ${file}: without it, the game starts with a password that everybody can look up. For a new password, stop the game, remove that block and run \`opscrew provision\` before the game starts again: the server then makes a random one.`;
  }
  if (game !== undefined) {
    return `Note: this plan no longer has gameServer.agent.rcon. OpsCrew takes the RCON password out of the agent's credentials file, but the game's own config keeps RCON on with its last password. To turn RCON off in the game too, stop the game, ${rconOffWords(game, linuxGsmHomeDir(plan.app.name))}, and start the game. Or keep an empty controls list (controls: []) with world-backup or config-edit in the plan, and the agent does it.`;
  }
  return `Note: this plan no longer has gameServer.agent.rcon. OpsCrew takes the RCON password out of the agent's credentials file, but the game's own config keeps RCON on the loopback address with its last password. To turn RCON off in the game too, stop the game, set password inside rcon to "" in ${linuxGsmHomeDir(plan.app.name)}/serverfiles/armarserver_config.json, and start the game. Or keep an empty controls list (controls: []) with world-backup or config-edit in the plan, and the agent does it.`;
}

/** How the user turns RCON of `game` off by hand in its files under `home` (#600). */
function rconOffWords(game: LinuxGsmRconGame, home: string): string {
  const name = (pointer: string) =>
    /\[@name=([^\]]+)\]\/@value$/.exec(pointer)?.[1] ??
    pointer.split("/").at(-1)?.replaceAll("~1", "/") ??
    pointer;
  return listText(
    game.writes.flatMap((write) => {
      const path = `${home}/${write.root === "data" ? "serverfiles/" : ""}${write.file}`;
      if (write.format === "linuxgsm") return [`remove OpsCrew's block at the end of ${path}`];
      if (write.format === "battleye") return [`remove RConPassword and RConPort from ${path}`];
      const changes = [
        // One with the same text on and off stays: the game needs its console without RCON too.
        ...(write.enabled === undefined || write.enabled.text[0] === write.enabled.text[1]
          ? []
          : [`set ${name(write.enabled.pointer)} to ${write.enabled.text[1]}`]),
        ...(write.password === undefined
          ? []
          : [
              game.emptyIsOff === true
                ? `empty ${name(write.password)}`
                : `change ${name(write.password)}`,
            ]),
      ];
      return changes.length === 0 ? [] : [`${listText(changes)} in ${path}`];
    }),
  );
}

export function bedrockPreexecutableNote(
  plan: DeployPlan,
  current: Pick<LinuxGsmFacts, "bedrockPreexecutable"> | undefined,
): string | undefined {
  if (linuxGsmOf(plan)?.serverScript !== "mcbserver") return undefined;
  const file = current?.bedrockPreexecutable;
  if (file === undefined) return undefined;
  const home = linuxGsmHomeDir(plan.app.name);
  return `Note: ${home}/lgsm/config-lgsm/mcbserver/${file} sets preexecutable, which overrides OpsCrew's Bedrock public-IP helper. OpsCrew left your config unchanged; if this server is behind NAT, set server-public-ip=<public-ip> in ${home}/serverfiles/server.properties by hand.`;
}

/**
 * Plain-English summary note shown when switching a game server from native LinuxGSM to Docker
 * through `opscrew provision` (FR-9271, plan.md D12). Shown to the owner in the summary /
 * approval text only; never part of any host or IaC plan or its hash.
 */
export function nativeToDockerWorldNote(
  plan: Pick<DeployPlan, "app" | "gameServer">,
  flags = "",
): string | undefined {
  if (plan.gameServer === undefined || gameServerRuntimeOf(plan) !== "docker") return undefined;
  const home = linuxGsmHomeDir(plan.app.name);
  return `Note: provisioning to Docker starts a fresh world and does not carry the existing world in ${home}. To move the world from native LinuxGSM to Docker instead, run \`${MIGRATE_COMMAND}${flags}\`.`;
}

function commandFlagsFrom(command: string): string {
  const prefix = "opscrew provision";
  return command.startsWith(prefix) ? command.slice(prefix.length) : "";
}

/**
 * True when the game's unit starts after the private network's WireGuard interfaces: a service
 * runs on another server and the network isn't a mesh alone (whose ordering is Later).
 */
function afterPrivateNetwork(plan: DeployPlan): boolean {
  return hasRemoteServices(plan) && plan.network !== undefined && !isMeshOnlyNetwork(plan.network);
}

/**
 * A native game's LinuxGSM ports moved by its `portOffset`, as `<port>/<tcp|udp>`, public and
 * loopback-only alike, and RCON's (`linuxGsmPorts` of a second app's desired host, feature 094).
 */
export function linuxGsmHostPorts(plan: DeployPlan): string[] {
  return linuxGsmPortSpecs(plan);
}

/**
 * The `linuxgsm` step's ports (feature 094, plan.md D4): each port's targets get its default moved
 * by `portOffset`; a `derived` port gets nothing, nor does one the agent's RCON writes (`agent`,
 * feature 091). The ports helper comes with config-file targets.
 * `undefined` when the game has no `ports`, so its step and hash stay as they were.
 */
export function linuxGsmPortsOf(plan: DeployPlan): DesiredLinuxGsmPorts | undefined {
  const lgsm = linuxGsmOf(plan);
  if (lgsm?.ports === undefined || lgsm.ports.length === 0) return undefined;
  const offset = lgsm.portOffset ?? 0;
  const variables: { name: string; value: number }[] = [];
  const files: DesiredLinuxGsmPorts["files"][number][] = [];
  for (const entry of lgsm.ports) {
    if (typeof entry.set === "string") continue;
    const value = entry.default + offset;
    for (const target of entry.set) {
      if ("lgsm" in target) variables.push({ name: target.lgsm, value });
      else files.push({ ...target, value });
    }
  }
  return {
    variables,
    files,
    ...(files.length > 0 ? { helper: renderLinuxGsmPortsHelper().script } : {}),
  };
}

/**
 * The public ports the `linuxgsm` step opens in ufw under the game's own comment, on a server
 * OpsCrew created (a cloud target, or a second app's; plan.md D5, Q4): an empty list for a game
 * without any, whose rules an earlier plan left the step then deletes (FR-9416). `undefined`
 * elsewhere, where the host plan's ufw step opens `app.publicPorts`. A game migration to native
 * (092) passes the same.
 */
export function gameUfwPorts(plan: DeployPlan): string[] | undefined {
  const created =
    isCloudTarget(plan.target) ||
    (plan.target.provider === "own" && plan.target.shares !== undefined);
  if (!created) return undefined;
  return (plan.app.publicPorts ?? []).map((entry) => `${entry.port}/${entry.protocol}`);
}

/**
 * Builds the standalone hash-bindable {@link HostPlan} for a server's bare-metal LinuxGSM
 * runtime (`opscrew-gamesrv-<app>.service`), or `undefined` when `plan` does not use
 * `gameServer.runtime: "linuxgsm"` and `removing` is not set. With a service on another server and
 * a WireGuard network, the game starts after the private network (093, D5); otherwise the step and
 * its hash are as on one host.
 */
export function cloudLinuxGsmPlan(
  plan: DeployPlan,
  current: LinuxGsmFacts | undefined,
  options: {
    removing?: boolean;
    purgeData?: boolean;
    /** The plan's start script as the commit has it (`readStartScript`). */
    startScript?: DesiredStartScript | undefined;
  } = {},
): HostPlan | undefined {
  const lgsm = linuxGsmOf(plan);
  if (lgsm !== undefined) {
    requireValidGameServerPolicies(plan);
    checkGameServerAgent(plan);
    const bounds = renderGameAgentBounds(plan);
    const ports = linuxGsmPortsOf(plan);
    const ufwPublicPorts = gameUfwPorts(plan);
    const publicPages = publicAdminPortsOf(plan);
    const adminEdgePorts = publicPages
      .filter((page) => isNativeGamePage(plan, page))
      .map((page) => page.port);
    const keepAdminEdgeSite = publicPages.length > 0 && adminEdgePorts.length === 0;
    const { startScript } = options;
    const steamLogin = gameNeedsSteamLogin(plan);
    if (lgsm.startScript !== undefined && startScript === undefined) {
      throw new Error("The plan's start script was not read before its host plan.");
    }
    return planLinuxGsm({
      app: plan.app.name,
      enabled: true,
      serverScript: lgsm.serverScript,
      aptPackages: lgsm.aptPackages,
      memoryMb: lgsm.memoryMb,
      cpuQuotaPercent: lgsm.cpuQuotaPercent,
      ...(afterPrivateNetwork(plan) ? { afterPrivateNetwork: true } : {}),
      linuxgsmUrl: TOOLS.linuxgsm.url,
      linuxgsmSha256: TOOLS.linuxgsm.sha256,
      ...(bounds === undefined
        ? {}
        : {
            nativeAgent: {
              boundsJson: bounds.content,
              script: renderNativeGameAgentScript(plan),
              ...(startScript === undefined ? {} : { startScript: true }),
              ...(steamLogin ? { steamLogin: true } : {}),
            },
          }),
      ...(startScript === undefined ? {} : { startScript }),
      ...(ports === undefined ? {} : { ports }),
      ...(ufwPublicPorts === undefined ? {} : { ufwPublicPorts }),
      // Always pass `adminEdgePorts` (even when empty) so `planLinuxGsm` detects and removes stale
      // `opscrew-admin-edge-<app>` ufw rules (and `/srv/edge/sites/<app>.*` only when no companion
      // public admin page remains, Round-2 B2) while omitting params on clean servers (SC-12002).
      adminEdgePorts,
      ...(keepAdminEdgeSite ? { keepAdminEdgeSite: true } : {}),
      ...(steamLogin ? { steamLogin: true } : {}),
      current,
    });
  }
  if (options.removing === true) {
    return planLinuxGsm({
      app: plan.app.name,
      enabled: false,
      keepAgentBounds: gameServerAgentOf(plan) !== undefined,
      purgeData: options.purgeData,
      // The app's Docker side serves its public ports from now on: ufw keeps their rules (094).
      retainPorts: (plan.app.publicPorts ?? []).map((port) => `${port.port}/${port.protocol}`),
      // The game's files stay on the server, but not the account that downloaded them (#636).
      dropSteamLogin: current?.steamLogin === "present",
      current,
    });
  }
  return undefined;
}

/** Shown with the approval of a game with a Steam login: what LinuxGSM itself does with it (#636). */
const STEAM_LOGIN_NOTE =
  "Note: this game's server files need a Steam login. OpsCrew sends it to the server on standard input and never shows it. LinuxGSM passes the user name and the password to SteamCMD on its command line, where the server's other users can see them while SteamCMD runs, so use a Steam account made only for this server.";

async function applyLinuxGsmOnRemote(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    remote: RemoteExec;
    privilege: HostPrivilege;
    rootImage?: string | undefined;
    apply: HostAdapterApi["apply"];
    phase: PhaseName;
    command: string;
    planOnly?: boolean | undefined;
    removing: boolean;
    /** Inspect the server and remove what is found there, though nothing says it was installed. */
    probe?: boolean | undefined;
    purgeData?: boolean | undefined;
    /** True when the caller already displayed {@link nativeToDockerWorldNote} in this run. */
    skipNativeToDockerNote?: boolean | undefined;
    inspect?: CloudLinuxGsmHost["inspect"] | undefined;
  },
): Promise<HostPlanOutcome | undefined> {
  const { plan, remote, privilege, rootImage } = input;
  const lgsm = linuxGsmOf(plan);
  const enabled = lgsm !== undefined;
  if (!enabled && !input.removing && input.probe !== true) return undefined;
  if (enabled) requireValidGameServerPolicies(plan);
  const steamLogin = await requireSteamLogin(deps, plan);

  const unit = linuxGsmUnitName(plan.app.name);
  const readFacts =
    input.inspect ??
    ((
      r: RemoteExec,
      app: string,
      script?: string,
      ports?: DesiredLinuxGsmPorts,
      login?: SteamLogin,
    ) => inspectLinuxGsm(r, app, script, privilege, rootImage, ports, login));
  // The same ports as the step's, so the inspection reads what the step would write.
  const ports = linuxGsmPortsOf(plan);
  const current =
    steamLogin !== undefined
      ? await readFacts(remote, plan.app.name, lgsm?.serverScript, ports, steamLogin)
      : ports === undefined
        ? await readFacts(remote, plan.app.name, lgsm?.serverScript)
        : await readFacts(remote, plan.app.name, lgsm?.serverScript, ports);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect bare-metal LinuxGSM runtime state on the server (read-only)",
    target: "server",
    decision: "allow",
  });
  // Found on the server: the service, its unit or the agent files of an earlier bare-metal runtime.
  if (!enabled && !input.removing && !linuxGsmInstalled(current)) return undefined;
  const removing = !enabled;
  const startScript = await readStartScript(deps, plan);

  const hostPlan = cloudLinuxGsmPlan(plan, current, {
    removing,
    ...(input.purgeData === true ? { purgeData: true } : {}),
    ...(startScript === undefined ? {} : { startScript }),
  });
  if (hostPlan === undefined) return undefined;

  const title = enabled
    ? `Install bare-metal LinuxGSM runtime (${lgsm.serverScript} via ${unit})`
    : `Remove bare-metal LinuxGSM runtime (${unit})`;
  const notes = (
    enabled
      ? [
          gameAgentApprovalNote(plan),
          startScriptApprovalNote(plan),
          otherReleaseWaitsNote(startScript, current),
          droppedRconNote(plan, current),
          steamLogin === undefined ? undefined : STEAM_LOGIN_NOTE,
          firstPasswordNote(plan, current, hostPlan),
          bedrockPreexecutableNote(plan, current),
          ...adminPageApprovalNotes(plan),
        ]
      : input.skipNativeToDockerNote === true
        ? []
        : [nativeToDockerWorldNote(plan, commandFlagsFrom(input.command))]
  ).filter((note) => note !== undefined);

  return approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote,
    apply: (r, p, opts) =>
      input.apply(r, p, rootImage === undefined ? opts : { ...opts, rootImage }),
    // The step changes ufw only for the game's own ports, never SSH or its rule: no login check.
    verifyLogin: async () => true,
    title,
    ...(notes.length === 0 ? {} : { intro: notes }),
    server: "the server",
    planOf: "the bare-metal LinuxGSM runtime",
    upToDate: enabled
      ? `The bare-metal LinuxGSM runtime (${unit}) is already up to date.`
      : `No bare-metal LinuxGSM runtime is installed for "${plan.app.name}".`,
    command: input.command,
    phase: input.phase,
    ...(input.planOnly === true ? { planOnly: true } : {}),
    secrets: async (changes) => {
      if (steamLogin === undefined || changes.length === 0) return {};
      await keepSteamLogin(deps, steamLogin);
      return { steamUser: steamLogin.user, steamPassword: steamLogin.password };
    },
    applying: enabled
      ? `Installing bare-metal LinuxGSM runtime (${lgsm.serverScript})`
      : `Removing bare-metal LinuxGSM runtime (${unit})`,
  });
}

/**
 * On a cloud VPS OpsCrew created, installs, updates, or removes the bare-metal LinuxGSM runtime
 * via a SHA-256 hash-approved root-owned host plan (ADR 0043, feature 082).
 * Returns `undefined` when `plan` is not a cloud server or neither enables nor removes LinuxGSM.
 */
export async function applyCloudLinuxGsm(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    services: Pick<ProvisionServices, "remote" | "own">;
    phase: PhaseName;
    command: string;
    planOnly?: boolean;
    /** With `planOnly`: told why the plan can't be shown yet (`ProvisionResult.later`). */
    later?: LaterPlan[];
    hadLinuxGsm?: boolean;
    removing?: boolean;
    purgeData?: boolean;
    skipNativeToDockerNote?: boolean;
    host?: CloudLinuxGsmHost;
  },
): Promise<HostPlanOutcome | undefined> {
  const { plan } = input;
  if (!isCloudTarget(plan.target)) return undefined;
  const enabled = linuxGsmOf(plan) !== undefined;
  const removing =
    !enabled &&
    (input.removing === true ||
      (input.hadLinuxGsm ?? (await committedHasLinuxGsm(deps.paths.root, plan, deps.runner))));
  // A Docker game server: the server may still run an earlier bare-metal runtime.
  const probe = !enabled && !removing && plan.gameServer !== undefined;
  if (!enabled && !removing && !probe) return undefined;

  if (enabled) requireValidGameServerPolicies(plan);

  const unit = linuxGsmUnitName(plan.app.name);
  const remote = await deployShell(deps, plan, input.services);
  if (remote === undefined) {
    if (probe) return undefined;
    if (input.planOnly === true) {
      follows(deps, input.later, {
        plan: "the host plan for the LinuxGSM game server",
        why: `The server does not exist yet, so the bare-metal LinuxGSM host plan (${unit}) will be shown and approved once the server is created.`,
      });
      return undefined;
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew could not connect to the server over SSH to ${enabled ? "install" : "remove"} the bare-metal LinuxGSM runtime (${unit}). Nothing was changed on the server.`,
      { hint: `Run \`${input.command}\` again once the server is reachable over SSH.` },
    );
  }

  return applyLinuxGsmOnRemote(deps, {
    plan,
    remote,
    privilege: "docker",
    rootImage: IMAGES.caddy.ref,
    apply: input.host?.apply ?? input.services.own?.host?.apply ?? applyHostPlan,
    phase: input.phase,
    command: input.command,
    planOnly: input.planOnly,
    removing,
    probe,
    purgeData: input.purgeData,
    skipNativeToDockerNote: input.skipNativeToDockerNote,
    inspect: input.host?.inspect,
  });
}

/**
 * On a user-owned Linux server (`target.provider === "own"`), installs, updates, or removes the
 * bare-metal LinuxGSM runtime using the already-connected host SSH session. A second app on a
 * server OpsCrew created (`target.shares`) does so as root through its login's Docker, as
 * {@link applyCloudLinuxGsm} does (feature 094).
 */
export async function applyOwnLinuxGsm(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    remote: RemoteExec;
    privilege?: HostPrivilege | "sudo-password" | "none" | undefined;
    apply?: HostAdapterApi["apply"] | undefined;
    phase: PhaseName;
    command: string;
    planOnly?: boolean | undefined;
    hadLinuxGsm?: boolean | undefined;
    removing?: boolean | undefined;
    purgeData?: boolean | undefined;
    skipNativeToDockerNote?: boolean | undefined;
    host?: CloudLinuxGsmHost | undefined;
  },
): Promise<HostPlanOutcome | undefined> {
  const { plan } = input;
  if (plan.target.provider !== "own") return undefined;
  const shared = plan.target.shares !== undefined;
  const privilege = shared ? "docker" : input.privilege;
  const enabled = linuxGsmOf(plan) !== undefined;
  const removing =
    !enabled &&
    (input.removing === true ||
      (input.hadLinuxGsm ?? (await committedHasLinuxGsm(deps.paths.root, plan, deps.runner))));
  // A Docker game server: the server may still run an earlier bare-metal runtime (read as root).
  const probe =
    !enabled &&
    !removing &&
    plan.gameServer !== undefined &&
    privilege !== "sudo-password" &&
    privilege !== "none";
  if (!enabled && !removing && !probe) return undefined;

  if (privilege === "sudo-password" || privilege === "none") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Bare-metal LinuxGSM on your own server requires root or passwordless sudo (detected SSH privilege: "${privilege}"). Nothing was changed on the server.`,
      {
        hint: "Connect as root or configure passwordless sudo for the admin user, then run the command again.",
      },
    );
  }

  return applyLinuxGsmOnRemote(deps, {
    plan,
    remote: input.remote,
    privilege: privilege ?? "root",
    ...(shared ? { rootImage: SECOND_APP_ROOT_IMAGE } : {}),
    apply: input.host?.apply ?? input.apply ?? applyHostPlan,
    phase: input.phase,
    command: input.command,
    planOnly: input.planOnly,
    removing,
    probe,
    purgeData: input.purgeData,
    skipNativeToDockerNote: input.skipNativeToDockerNote,
    inspect: input.host?.inspect,
  });
}
