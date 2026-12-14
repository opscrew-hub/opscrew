import { inspectSwarmHost, planSwarmDeploy, swarmStackName } from "@opscrew/connector-ssh-host";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { ownSwarmStack, readOwnSwarmPin } from "../own/swarm";
import { connectOwnServer } from "../shared/own-server";
import type { HostDifference } from "./host";
import type { DriftOptions, DriftReport } from "./types";

/**
 * Read-only drift check for an app deployed on the user's own Docker Swarm manager over SSH
 * (T7507, ADR 0045):
 * - Connects over SSH with pinned host key and inspects Swarm state read-only (`inspectSwarmHost`).
 * - Compares cluster ID and data node ID against `.opscrew/own-swarm.json`.
 * - Checks that stack `opscrew-<app>` exists, all services have desired replicas running, and
 *   `planSwarmDeploy` has no blocking findings (such as port conflicts or foreign stack collision).
 */
export async function ownSwarmDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DriftOptions = {},
): Promise<DriftReport> {
  const stackName = swarmStackName(plan.app.name);
  const session = await connectOwnServer(deps, {
    hostKey: options.hostKey,
    services: options.services?.own,
  });

  deps.reporter.step("Inspecting Docker Swarm over SSH (read-only)");
  const facts = await inspectSwarmHost(session.remote);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect Docker Swarm for drift (read-only)",
    target: "own-swarm",
    decision: "allow",
  });

  const differences: HostDifference[] = [];
  const notes: string[] = [];

  for (const finding of facts.findings) {
    differences.push({
      area: "server",
      title: `Docker Swarm (${finding.code})`,
      detail: `${finding.message} ${finding.hint}`,
      restoredByProvision: false,
    });
  }

  const pin = await readOwnSwarmPin(deps.paths);
  if (pin === undefined) {
    notes.push(
      "OpsCrew's local Swarm pin (.opscrew/own-swarm.json) is missing; run `opscrew provision` to record the cluster and data node pin again.",
    );
  } else {
    if (facts.clusterId !== undefined && facts.clusterId !== pin.clusterId) {
      differences.push({
        area: "record",
        title: "Docker Swarm cluster mismatch",
        detail: `App is pinned to cluster ${pin.clusterId}, but SSH reached cluster ${facts.clusterId}.`,
        restoredByProvision: false,
      });
    }
    if (facts.nodeId !== undefined && facts.nodeId !== pin.dataNodeId) {
      differences.push({
        area: "record",
        title: "Docker Swarm data-node pin mismatch",
        detail: `App data is pinned to node ${pin.dataNodeId}, but SSH reached node ${facts.nodeId}. Reconnect to ${pin.dataNodeId} or move volumes manually before re-pinning.`,
        restoredByProvision: false,
      });
    }
  }

  if (facts.active && facts.controlAvailable) {
    const existing = facts.stacks.find((s) => s.name === stackName);
    if (existing === undefined) {
      differences.push({
        area: "app",
        title: `Swarm stack "${stackName}" is missing`,
        detail: `Stack "${stackName}" is not deployed on the Swarm. Run \`opscrew provision\` to deploy it.`,
        restoredByProvision: true,
      });
    } else {
      const services = facts.services.filter((s) => s.stack === stackName);
      for (const svc of services) {
        const [runningStr = "0", desiredStr = "0"] = svc.replicas.split("/");
        const running = Number.parseInt(runningStr, 10);
        const desired = Number.parseInt(desiredStr, 10);
        if (Number.isNaN(running) || Number.isNaN(desired) || desired === 0 || running < desired) {
          differences.push({
            area: "app",
            title: `Swarm service ${svc.name} is not at desired replicas`,
            detail: `Service "${svc.name}" reports ${svc.replicas} replicas. Inspect with \`docker stack ps ${stackName}\`.`,
            restoredByProvision: false,
          });
        }
      }
    }

    if (facts.nodeId !== undefined && (pin === undefined || pin.dataNodeId === facts.nodeId)) {
      const { rendered, configFiles, ports } = ownSwarmStack(
        plan,
        { acmeEmail: undefined },
        facts.nodeId,
      );
      const deployPlan = planSwarmDeploy(facts, {
        app: plan.app.name,
        stackContent: rendered.stack.content,
        configFiles,
        ports,
        ownedByOpsCrew: pin !== undefined,
      });
      const existingCodes = new Set(facts.findings.map((f) => f.code));
      for (const finding of deployPlan.findings) {
        if (existingCodes.has(finding.code)) continue;
        differences.push({
          area: "server",
          title: `Swarm deploy check (${finding.code})`,
          detail: `${finding.message} ${finding.hint}`,
          restoredByProvision: false,
        });
      }
    }
  }

  return {
    drift: [],
    pending: [],
    files: { changed: [], created: [] },
    foreignDnsRecords: [],
    host: { differences },
    clean: differences.length === 0,
    checkedAt: deps.clock.now().toISOString(),
    provider: "own",
    ...(notes.length > 0 ? { notes } : {}),
  };
}
