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
  type HostPlan,
  type HostPrivilege,
  inspectLinuxGsm,
  type LinuxGsmFacts,
  linuxGsmHomeDir,
  linuxGsmInstalled,
  linuxGsmUnitName,
  planLinuxGsm,
} from "@opscrew/connector-ssh-host";
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  checkGameServerAgent,
  gameAgentApprovalNote,
  hasRemoteServices,
  IMAGES,
  renderGameAgentBounds,
  renderNativeGameAgentScript,
  TOOLS,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  gameServerAgentOf,
  gameServerRuntimeOf,
  isCloudTarget,
  isMeshOnlyNetwork,
  linuxGsmOf,
} from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";
import type { PhaseDeps } from "../context";
import { MIGRATE_COMMAND } from "../game-migrate/texts";
import { planFile } from "../runners/words";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";
import { deployShell } from "../status/certificates";
import { requireValidGameServerPolicies } from "./game-agent";
import type { ProvisionServices } from "./types";

/** Optional host adapter overrides for testing {@link applyCloudLinuxGsm} and {@link applyOwnLinuxGsm}. */
export interface CloudLinuxGsmHost {
  inspect?: (remote: RemoteExec, app: string, serverScript?: string) => Promise<LinuxGsmFacts>;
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
 * Builds the standalone hash-bindable {@link HostPlan} for a server's bare-metal LinuxGSM
 * runtime (`opscrew-gamesrv-<app>.service`), or `undefined` when `plan` does not use
 * `gameServer.runtime: "linuxgsm"` and `removing` is not set. With a service on another server and
 * a WireGuard network, the game starts after the private network (093, D5); otherwise the step and
 * its hash are as on one host.
 */
export function cloudLinuxGsmPlan(
  plan: DeployPlan,
  current: LinuxGsmFacts | undefined,
  options: { removing?: boolean; purgeData?: boolean } = {},
): HostPlan | undefined {
  const lgsm = linuxGsmOf(plan);
  if (lgsm !== undefined) {
    requireValidGameServerPolicies(plan);
    checkGameServerAgent(plan);
    const bounds = renderGameAgentBounds(plan);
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
            nativeAgent: { boundsJson: bounds.content, script: renderNativeGameAgentScript(plan) },
          }),
      current,
    });
  }
  if (options.removing === true) {
    return planLinuxGsm({
      app: plan.app.name,
      enabled: false,
      keepAgentBounds: gameServerAgentOf(plan) !== undefined,
      purgeData: options.purgeData,
      current,
    });
  }
  return undefined;
}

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

  const unit = linuxGsmUnitName(plan.app.name);
  const readFacts =
    input.inspect ??
    ((r: RemoteExec, app: string, script?: string) =>
      inspectLinuxGsm(r, app, script, privilege, rootImage));
  const current = await readFacts(remote, plan.app.name, lgsm?.serverScript);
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

  const hostPlan = cloudLinuxGsmPlan(plan, current, {
    removing,
    ...(input.purgeData === true ? { purgeData: true } : {}),
  });
  if (hostPlan === undefined) return undefined;

  const title = enabled
    ? `Install bare-metal LinuxGSM runtime (${lgsm.serverScript} via ${unit})`
    : `Remove bare-metal LinuxGSM runtime (${unit})`;
  const note = enabled
    ? gameAgentApprovalNote(plan)
    : input.skipNativeToDockerNote === true
      ? undefined
      : nativeToDockerWorldNote(plan, commandFlagsFrom(input.command));

  return approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote,
    apply: (r, p, opts) =>
      input.apply(r, p, rootImage === undefined ? opts : { ...opts, rootImage }),
    // Installing or removing the bare-metal LinuxGSM runtime never changes SSH or firewall.
    verifyLogin: async () => true,
    title,
    ...(note === undefined ? {} : { intro: [note] }),
    server: "the server",
    planOf: "the bare-metal LinuxGSM runtime",
    upToDate: enabled
      ? `The bare-metal LinuxGSM runtime (${unit}) is already up to date.`
      : `No bare-metal LinuxGSM runtime is installed for "${plan.app.name}".`,
    command: input.command,
    phase: input.phase,
    ...(input.planOnly === true ? { planOnly: true } : {}),
    secrets: async () => ({}),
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
      deps.reporter.info(
        `The server does not exist yet, so the bare-metal LinuxGSM host plan (${unit}) will be shown and approved once the server is created.`,
      );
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
 * bare-metal LinuxGSM runtime using the already-connected host SSH session.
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
  if (plan.target.shares !== undefined) return undefined;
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
    input.privilege !== "sudo-password" &&
    input.privilege !== "none";
  if (!enabled && !removing && !probe) return undefined;

  if (input.privilege === "sudo-password" || input.privilege === "none") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Bare-metal LinuxGSM on your own server requires root or passwordless sudo (detected SSH privilege: "${input.privilege}"). Nothing was changed on the server.`,
      {
        hint: "Connect as root or configure passwordless sudo for the admin user, then run the command again.",
      },
    );
  }

  return applyLinuxGsmOnRemote(deps, {
    plan,
    remote: input.remote,
    privilege: input.privilege ?? "root",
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
