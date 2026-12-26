/**
 * Cloud-VPS root-owned host-plan installation and removal of the game-server action agent bounds
 * manifest (`/etc/opscrew/game-agent/<app>/bounds.json`, ADR 0043 D1, review-177 N1).
 *
 * On cloud servers OpsCrew created, the `deploy` SSH user has no sudo but belongs to the `docker`
 * group (`privilege: "docker"` in `@opscrew/connector-ssh-host`, ADR 0022). This helper reads the
 * installed bounds SHA-256 and applies the hash-approved `game-agent` host step as `root` through
 * the pinned Caddy image (`IMAGES.caddy.ref`), so CI/deploy can never widen bounds without a new
 * SHA-256 hash-approved host plan.
 */
import { join } from "node:path";
import {
  applyHostPlan,
  type HostPlan,
  planGameAgent,
  readGameAgentBoundsSha256,
} from "@opscrew/connector-ssh-host";
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  GAME_AGENT_SERVICE,
  gameAgentApprovalNote,
  gameAgentBoundsHash,
  gameAgentHostBoundsPath,
  IMAGES,
  renderGameAgentBounds,
  runtimeDir,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  gameServerAgentOf,
  isCloudTarget,
  linuxGsmOf,
} from "@opscrew/plan-schema";
import { blockingPolicyFailures, evaluateGameServerPolicies } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";
import { deployShell } from "../status/certificates";
import { follows } from "./plan-steps";
import type { LaterPlan, ProvisionServices } from "./types";

/** Optional host adapter overrides for testing {@link applyCloudGameAgent}. */
export interface CloudGameAgentHost {
  readBoundsSha256?: (remote: RemoteExec, app: string) => Promise<string | undefined>;
  apply?: HostAdapterApi["apply"];
}

/**
 * True when the environment's committed `compose.yaml` (`HEAD:<runtimeDir>/compose.yaml`, falling
 * back to the working copy only when not in a git checkout with `HEAD`) declares
 * `opscrew-game-agent`. Reading `HEAD` guarantees removal still runs even after `--plan-only` or
 * step 4 rewrites the working-tree `compose.yaml` without the agent.
 */
export async function committedHasGameAgent(
  root: string,
  plan: DeployPlan,
  runner?: Pick<PhaseDeps["runner"], "run">,
): Promise<boolean> {
  const relPath = `${runtimeDir(plan)}/compose.yaml`;
  if (runner !== undefined) {
    try {
      const res = await runner.run("git", ["show", `HEAD:${relPath}`], { cwd: root });
      if (res.exitCode === 0) return res.stdout.includes(`${GAME_AGENT_SERVICE}:`);
    } catch {
      // Fall back to on-disk compose.yaml when not inside a git checkout with HEAD.
    }
  }
  const compose = await readTextIfExists(join(root, relPath));
  return compose?.includes(`${GAME_AGENT_SERVICE}:`) === true;
}

/**
 * Checks game-server SecOps policies before any host plan is built or shown (ADR 0043 D6).
 * @throws OpsCrewError `PHASE_PRECONDITION` when any blocking game-server policy fails.
 */
export function requireValidGameServerPolicies(plan: DeployPlan): void {
  const blocking = blockingPolicyFailures(evaluateGameServerPolicies(plan));
  if (blocking.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The plan fails ${blocking.length} game-server security ${blocking.length === 1 ? "policy" : "policies"}: ${blocking.map((p) => p.title).join("; ")}. Nothing was changed.`,
    { hint: blocking.map((p) => p.message).join(" ") },
  );
}

/**
 * Builds the standalone hash-bindable {@link HostPlan} for a cloud server's root-owned game-server
 * bounds manifest (`/etc/opscrew/game-agent/<app>/bounds.json`), or `undefined` when `plan` has no
 * `gameServer.agent` block and `removing` is not set.
 */
export function cloudGameAgentPlan(
  plan: DeployPlan,
  currentBoundsSha256: string | undefined,
  options: { removing?: boolean } = {},
): HostPlan | undefined {
  const agent = gameServerAgentOf(plan);
  if (agent !== undefined) {
    requireValidGameServerPolicies(plan);
    const bounds = renderGameAgentBounds(plan);
    const hash = gameAgentBoundsHash(plan);
    if (bounds === undefined || hash === undefined) return undefined;
    return planGameAgent({
      app: plan.app.name,
      enabled: true,
      boundsJson: bounds.content,
      boundsSha256: hash,
      allowedActions: agent.allowedActions,
      currentBoundsSha256,
    });
  }
  if (plan.gameServer?.agent?.enabled === false || options.removing === true) {
    return planGameAgent({
      app: plan.app.name,
      enabled: false,
      currentPresent: currentBoundsSha256 !== undefined,
    });
  }
  return undefined;
}

/**
 * On a cloud VPS OpsCrew created, installs, updates, or removes the root-owned
 * `/etc/opscrew/game-agent/<app>/bounds.json` manifest via a SHA-256 hash-approved host plan
 * (ADR 0043 D1). Returns `undefined` when `plan` is not a cloud server or neither enables nor
 * removes the game-server agent.
 */
export async function applyCloudGameAgent(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    services: Pick<ProvisionServices, "remote" | "own">;
    phase: PhaseName;
    command: string;
    planOnly?: boolean;
    /** With `planOnly`: why its plan can't be shown yet is kept here for the run's result. */
    later?: LaterPlan[];
    /** Pre-computed before file writes so deleting `gameServer` still removes the host manifest. */
    hadGameAgent?: boolean;
    host?: CloudGameAgentHost;
  },
): Promise<HostPlanOutcome | undefined> {
  const { plan } = input;
  // LinuxGSM installs its bounds, script and fixed permissions together in the runtime plan.
  if (!isCloudTarget(plan.target) || linuxGsmOf(plan) !== undefined) return undefined;
  const enabled = gameServerAgentOf(plan) !== undefined;
  const removing =
    !enabled &&
    (plan.gameServer?.agent?.enabled === false ||
      (input.hadGameAgent ?? (await committedHasGameAgent(deps.paths.root, plan, deps.runner))));
  if (!enabled && !removing) return undefined;

  if (enabled) requireValidGameServerPolicies(plan);

  const remote = await deployShell(deps, plan, input.services);
  if (remote === undefined) {
    if (input.planOnly === true) {
      // A server that doesn't exist yet has no limits to take away.
      if (!enabled && input.hadGameAgent !== true) return undefined;
      follows(deps, input.later, {
        plan: "the host plan for the game server's limits",
        why: `The server does not exist yet, so the root-owned game-server bounds host plan (${gameAgentHostBoundsPath(plan)}) will be shown and approved once the server is created.`,
      });
      return undefined;
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew could not connect to the server over SSH to install the root-owned game-server bounds manifest (${gameAgentHostBoundsPath(plan)}). Nothing was changed on the server.`,
      { hint: `Run \`${input.command}\` again once the server is reachable over SSH.` },
    );
  }

  const rootImage = IMAGES.caddy.ref;
  const readSha =
    input.host?.readBoundsSha256 ??
    ((r: RemoteExec, app: string) => readGameAgentBoundsSha256(r, app, "docker", rootImage));
  const currentSha = await readSha(remote, plan.app.name);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "read the server's root-owned game-server bounds manifest digest (read-only)",
    target: "server",
    decision: "allow",
  });

  const hostPlan = cloudGameAgentPlan(plan, currentSha, { removing });
  if (hostPlan === undefined) return undefined;

  const baseApply = input.host?.apply ?? input.services.own?.host?.apply ?? applyHostPlan;
  const note = gameAgentApprovalNote(plan);
  const title = enabled
    ? `Install root-owned game-server bounds manifest (${gameAgentHostBoundsPath(plan)})`
    : `Remove root-owned game-server bounds manifest (${gameAgentHostBoundsPath(plan)})`;

  return approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote,
    apply: (r, p, opts) => baseApply(r, p, { ...opts, rootImage }),
    // Installing or removing /etc/opscrew/game-agent/<app>/bounds.json never changes SSH or firewall.
    verifyLogin: async () => true,
    title,
    server: "the server",
    planOf: "the game-server bounds manifest",
    upToDate: enabled
      ? `The root-owned game-server bounds manifest (${gameAgentHostBoundsPath(plan)}) is already up to date.`
      : `No root-owned game-server bounds manifest is installed for "${plan.app.name}".`,
    ...(note !== undefined ? { intro: [note] } : {}),
    command: input.command,
    phase: input.phase,
    ...(input.planOnly === true ? { planOnly: true } : {}),
    secrets: async () => ({}),
    applying: enabled
      ? `Installing root-owned game-server bounds manifest (${gameAgentHostBoundsPath(plan)})`
      : `Removing root-owned game-server bounds manifest (${gameAgentHostBoundsPath(plan)})`,
  });
}
