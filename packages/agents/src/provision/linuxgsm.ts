/**
 * Cloud-VPS root-owned host-plan installation and removal of the bare-metal LinuxGSM game-server
 * runtime (ADR 0043 bare-metal LinuxGSM amendment, feature 082, issue #346).
 *
 * On cloud servers OpsCrew created, the `deploy` SSH user has no sudo but belongs to the `docker`
 * group (`privilege: "docker"` in `@opscrew/connector-ssh-host`, ADR 0022). This helper reads the
 * installed bare-metal LinuxGSM state and applies the hash-approved `linuxgsm` host step as `root`
 * through the pinned Caddy image (`IMAGES.caddy.ref`), using the commit- and SHA-256-pinned
 * `TOOLS.linuxgsm` from `@opscrew/iac-templates`.
 */
import {
  applyHostPlan,
  type HostPlan,
  inspectLinuxGsm,
  type LinuxGsmConsole,
  type LinuxGsmFacts,
  linuxGsmUnitName,
  planLinuxGsm,
} from "@opscrew/connector-ssh-host";
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { IMAGES, TOOLS } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  gameServerAgentOf,
  isCloudTarget,
  linuxGsmOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";
import { deployShell } from "../status/certificates";
import { requireValidGameServerPolicies } from "./game-agent";
import type { ProvisionServices } from "./types";

/** Optional host adapter overrides for testing {@link applyCloudLinuxGsm}. */
export interface CloudLinuxGsmHost {
  inspect?: (remote: RemoteExec, app: string, serverScript: string) => Promise<LinuxGsmFacts>;
  apply?: HostAdapterApi["apply"];
}

/**
 * Builds the standalone hash-bindable {@link HostPlan} for a cloud server's bare-metal LinuxGSM
 * runtime (`opscrew-gamesrv-<app>.service`), or `undefined` when `plan` does not use
 * `gameServer.runtime: "linuxgsm"` and `removing` is not set.
 */
export function cloudLinuxGsmPlan(
  plan: DeployPlan,
  current: LinuxGsmFacts | undefined,
  options: { removing?: boolean; purgeData?: boolean } = {},
): HostPlan | undefined {
  const lgsm = linuxGsmOf(plan);
  if (lgsm !== undefined) {
    requireValidGameServerPolicies(plan);
    const agent = gameServerAgentOf(plan);
    const consoleMode: LinuxGsmConsole | undefined =
      agent === undefined ? undefined : agent.console === "rcon" ? "rcon" : "linuxgsm";
    const agentUser = plan.target.provider === "own" ? plan.target.deployUser : "deploy";
    return planLinuxGsm({
      app: plan.app.name,
      enabled: true,
      serverScript: lgsm.serverScript,
      aptPackages: lgsm.aptPackages,
      memoryMb: lgsm.memoryMb,
      cpuQuotaPercent: lgsm.cpuQuotaPercent,
      linuxgsmUrl: TOOLS.linuxgsm.url,
      linuxgsmSha256: TOOLS.linuxgsm.sha256,
      ...(agent === undefined ? {} : { agentUser, console: consoleMode }),
      current,
    });
  }
  if (options.removing === true) {
    return planLinuxGsm({
      app: plan.app.name,
      enabled: false,
      purgeData: options.purgeData,
      current,
    });
  }
  return undefined;
}

/**
 * On a cloud VPS OpsCrew created, installs, updates, or removes the bare-metal LinuxGSM runtime
 * via a SHA-256 hash-approved root-owned host plan (ADR 0043, feature 082).
 * Returns `undefined` when `plan` is not a cloud server or does not use `gameServer.runtime: "linuxgsm"`.
 */
export async function applyCloudLinuxGsm(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    services: Pick<ProvisionServices, "remote" | "own">;
    phase: PhaseName;
    command: string;
    planOnly?: boolean;
    removing?: boolean;
    purgeData?: boolean;
    host?: CloudLinuxGsmHost;
  },
): Promise<HostPlanOutcome | undefined> {
  const { plan } = input;
  if (!isCloudTarget(plan.target)) return undefined;
  const lgsm = linuxGsmOf(plan);
  const enabled = lgsm !== undefined;
  const removing = !enabled && input.removing === true;
  if (!enabled && !removing) return undefined;

  if (enabled) requireValidGameServerPolicies(plan);

  const unit = linuxGsmUnitName(plan.app.name);
  const remote = await deployShell(deps, plan, input.services);
  if (remote === undefined) {
    if (input.planOnly === true) {
      deps.reporter.info(
        `The server does not exist yet, so the bare-metal LinuxGSM host plan (${unit}) will be shown and approved once the server is created.`,
      );
      return undefined;
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew could not connect to the server over SSH to install the bare-metal LinuxGSM runtime (${unit}). Nothing was changed on the server.`,
      { hint: `Run \`${input.command}\` again once the server is reachable over SSH.` },
    );
  }

  const rootImage = IMAGES.caddy.ref;
  const serverScript = lgsm?.serverScript ?? "linuxgsm";
  const readFacts =
    input.host?.inspect ??
    ((r: RemoteExec, app: string, script: string) =>
      inspectLinuxGsm(r, app, script, "docker", rootImage));
  const current = await readFacts(remote, plan.app.name, serverScript);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect bare-metal LinuxGSM runtime state on the server (read-only)",
    target: "server",
    decision: "allow",
  });

  const hostPlan = cloudLinuxGsmPlan(plan, current, {
    removing,
    ...(input.purgeData === true ? { purgeData: true } : {}),
  });
  if (hostPlan === undefined) return undefined;

  const baseApply = input.host?.apply ?? input.services.own?.host?.apply ?? applyHostPlan;
  const title = enabled
    ? `Install bare-metal LinuxGSM runtime (${lgsm.serverScript} via ${unit})`
    : `Remove bare-metal LinuxGSM runtime (${unit})`;

  return approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote,
    apply: (r, p, opts) => baseApply(r, p, { ...opts, rootImage }),
    // Installing or removing the bare-metal LinuxGSM runtime never changes SSH or firewall.
    verifyLogin: async () => true,
    title,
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
