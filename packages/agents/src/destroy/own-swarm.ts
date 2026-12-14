import {
  applySwarmPlan,
  inspectSwarmHost,
  planSwarmRemove,
  swarmPlanHash,
  swarmStackName,
} from "@opscrew/connector-ssh-host";
import type { ResourceChange } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { readOwnSwarmPin, removeOwnSwarmPin, resolveOwnSwarmNode } from "../own/swarm";
import { connectOwnServer } from "../shared/own-server";
import type { DestroyOptions, DestroyResult } from "./types";

const SWARM_SERVER_STAYS =
  "Your server, Docker Swarm cluster, named data volumes, and any external DNS records or Cloudflare Tunnel stay intact: OpsCrew never leaves the Swarm, removes other stacks, deletes Swarm volumes, or changes external DNS automatically.";

/**
 * Removes an app's Docker Swarm stack from the user's own Swarm manager over SSH (ADR 0045, T7507):
 * - Read-only `inspectSwarmHost` (audited).
 * - Validates active manager, cluster ID, AND data-node ID against `.opscrew/own-swarm.json` via
 *   `resolveOwnSwarmNode` BEFORE any branch, so an inactive Swarm, worker node, or mismatched
 *   cluster/node can NEVER silently delete `.opscrew/own-swarm.json` (L1).
 * - Requires destroy-grade SHA-256 hash approval (`allowDestroy: true` + typed stack name `opscrew-<app>`).
 * - Reports removed stack/files/pin in `destroyed` and cleans up `.opscrew/own-swarm.json`.
 */
export async function destroyOwnSwarm(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DestroyOptions = {},
): Promise<DestroyResult> {
  const stackName = swarmStackName(plan.app.name);
  deps.reporter.step("Connecting to your Docker Swarm manager over SSH");
  const session = await connectOwnServer(deps, {
    hostKey: options.hostKey,
    services: options.services?.own,
  });

  deps.reporter.step("Inspecting Docker Swarm state (read-only)");
  const facts = await inspectSwarmHost(session.remote);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect Docker Swarm manager before destroy (read-only)",
    target: "own server",
    decision: "allow",
  });

  // L1 & ADR 0045 §3: refuse inactive Swarm, worker node, missing IDs, or cluster/node mismatch
  // BEFORE checking stack absence or removing .opscrew/own-swarm.json.
  await resolveOwnSwarmNode(deps.paths, plan, facts, "opscrew destroy");

  const pin = await readOwnSwarmPin(deps.paths);
  const existing = facts.stacks.find((s) => s.name === stackName);
  if (existing === undefined) {
    await removeOwnSwarmPin(deps.paths);
    deps.reporter.info(`Swarm stack "${stackName}" is already absent on the manager.`);
    return {
      destroyed:
        pin !== undefined
          ? [
              {
                address: "own_swarm_pin.local",
                action: "delete",
                type: "own_swarm_pin",
                name: "local",
                provider: "own",
              },
            ]
          : [],
      secretsRemoved: [],
      remaining: [SWARM_SERVER_STAYS],
    };
  }

  const removePlan = planSwarmRemove(facts, {
    app: plan.app.name,
    ownedByOpsCrew: pin !== undefined,
  });
  if (removePlan.findings.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew cannot remove Swarm stack "${stackName}": ${removePlan.findings.map((f) => f.message).join(" ")}`,
      { hint: removePlan.findings.map((f) => f.hint).join(" ") },
    );
  }

  const hash = swarmPlanHash(removePlan);
  const decision = await deps.approvals.request({
    kind: "host-apply",
    planHash: hash,
    title: `Remove Docker Swarm stack "${stackName}" from your own Swarm manager`,
    details: [
      `Stack to remove: ${stackName} (${existing.services} service${existing.services === 1 ? "" : "s"})`,
      `Cluster ID: ${removePlan.clusterId}`,
      `Stack file removed: ${removePlan.stackFilePath}`,
      "",
      SWARM_SERVER_STAYS,
    ].join("\n"),
    allowDestroy: true,
    confirmPhrase: stackName,
  });
  if (!decision.approved) {
    throw new OpsCrewError(
      "DESTROY_NOT_APPROVED",
      `Removing Swarm stack "${stackName}" was not approved with typed confirmation "${stackName}". Nothing was changed.`,
      { hint: `Run \`opscrew destroy\` again and confirm by typing ${stackName}.` },
    );
  }

  deps.reporter.step(`Removing Swarm stack "${stackName}"`);
  await applySwarmPlan(session.remote, removePlan, {
    approvedHash: hash,
    allowDestroy: true,
    confirmStackName: stackName,
  });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `remove Swarm stack "${stackName}" (${hash.slice(0, 12)})`,
    target: "own server",
    decision: "allow",
  });

  await removeOwnSwarmPin(deps.paths);
  deps.reporter.success(`Removed Swarm stack "${stackName}".`);

  const destroyed: ResourceChange[] = [
    {
      address: `docker_swarm_stack.${stackName}`,
      action: "delete",
      type: "docker_swarm_stack",
      name: stackName,
      provider: "own",
    },
    {
      address: `swarm_stack_files.${removePlan.stackFilePath}`,
      action: "delete",
      type: "swarm_stack_files",
      name: removePlan.stackFilePath,
      provider: "own",
    },
    ...(pin !== undefined
      ? [
          {
            address: "own_swarm_pin.local",
            action: "delete" as const,
            type: "own_swarm_pin",
            name: "local",
            provider: "own",
          },
        ]
      : []),
  ];

  return {
    destroyed,
    secretsRemoved: [],
    remaining: [SWARM_SERVER_STAYS],
    stackPlan: hash,
  };
}
