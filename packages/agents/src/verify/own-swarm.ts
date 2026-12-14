import { inspectSwarmHost, swarmStackName } from "@opscrew/connector-ssh-host";
import type { CheckResult } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { readOwnSwarmPin } from "../own/swarm";
import type { OwnServerServices } from "../provision/types";
import { checkResult } from "../shared";
import { connectOwnServer } from "../shared/own-server";

function parseReplicas(replicas: string): { running: number; desired: number } | undefined {
  const match = replicas.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { running: Number.parseInt(match[1], 10), desired: Number.parseInt(match[2], 10) };
}

/**
 * Read-only verification checks for an app deployed to the user's own Docker Swarm manager
 * over SSH (ADR 0045, T7507):
 * - Confirms the server is an active Swarm manager with cluster and node IDs.
 * - Confirms the recorded `.opscrew/own-swarm.json` pin matches the inspected cluster and node.
 * - Confirms the `opscrew-<app>` stack exists and all of its services have their desired replicas running.
 */
export async function verifyOwnSwarmStack(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { hostKey?: string | undefined; own?: OwnServerServices | undefined } = {},
): Promise<CheckResult[]> {
  const session = await connectOwnServer(deps, {
    hostKey: options.hostKey,
    services: options.own,
  });
  const facts = await inspectSwarmHost(session.remote);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "verify Docker Swarm stack (read-only)",
    target: "own server",
    decision: "allow",
  });

  const checks: CheckResult[] = [];
  if (!facts.active || !facts.controlAvailable || !facts.clusterId || !facts.nodeId) {
    checks.push(
      checkResult(
        "swarm-manager",
        "Docker Swarm manager",
        "high",
        "fail",
        facts.findings.map((f) => f.message).join(" ") ||
          "Server is not an active Docker Swarm manager.",
        {
          remediation:
            "Connect OpsCrew to an active Swarm manager node and check `docker info` on the host.",
        },
      ),
    );
    return checks;
  }
  checks.push(
    checkResult(
      "swarm-manager",
      "Docker Swarm manager",
      "info",
      "pass",
      `Active Docker Swarm manager (${facts.managers ?? 1} manager${(facts.managers ?? 1) === 1 ? "" : "s"}, ${facts.nodes ?? 1} node${(facts.nodes ?? 1) === 1 ? "" : "s"}).`,
    ),
  );

  const pin = await readOwnSwarmPin(deps.paths);
  if (pin === undefined) {
    checks.push(
      checkResult(
        "swarm-pin",
        "Docker Swarm data-node pin",
        "medium",
        "warn",
        "No local Swarm data-node pin (.opscrew/own-swarm.json) found; run `opscrew provision` to record it.",
      ),
    );
  } else if (pin.clusterId !== facts.clusterId || pin.dataNodeId !== facts.nodeId) {
    checks.push(
      checkResult(
        "swarm-pin",
        "Docker Swarm data-node pin",
        "high",
        "fail",
        `Recorded Swarm pin (cluster ${pin.clusterId}, node ${pin.dataNodeId}) does not match inspected manager (cluster ${facts.clusterId}, node ${facts.nodeId}).`,
        {
          remediation:
            "Reconnect OpsCrew to the manager node that holds your app's volumes, or follow the manual data-move steps before re-pinning.",
        },
      ),
    );
  } else {
    checks.push(
      checkResult(
        "swarm-pin",
        "Docker Swarm data-node pin",
        "info",
        "pass",
        `Swarm cluster and data-node pin match (${pin.dataNodeId}).`,
      ),
    );
  }

  const stackName = swarmStackName(plan.app.name);
  const stack = facts.stacks.find((s) => s.name === stackName);
  if (stack === undefined) {
    checks.push(
      checkResult(
        "swarm-stack",
        `Swarm stack ${stackName}`,
        "high",
        "fail",
        `Swarm stack "${stackName}" is not present on the manager.`,
        { remediation: "Run `opscrew provision` to deploy the Swarm stack." },
      ),
    );
    return checks;
  }

  const services = facts.services.filter((s) => s.stack === stackName);
  const unhealthy = services.filter((s) => {
    const parsed = parseReplicas(s.replicas);
    return parsed === undefined || parsed.desired === 0 || parsed.running < parsed.desired;
  });
  if (unhealthy.length > 0) {
    checks.push(
      checkResult(
        "swarm-stack",
        `Swarm stack ${stackName}`,
        "high",
        "fail",
        `Swarm stack "${stackName}" has unhealthy services: ${unhealthy.map((s) => `${s.name} (${s.replicas})`).join(", ")}.`,
        {
          remediation: `Run \`docker stack ps ${stackName}\` on the Swarm manager to inspect task failures.`,
        },
      ),
    );
  } else {
    checks.push(
      checkResult(
        "swarm-stack",
        `Swarm stack ${stackName}`,
        "info",
        "pass",
        `Swarm stack "${stackName}" is running (${services.length} service${services.length === 1 ? "" : "s"} healthy).`,
      ),
    );
  }

  return checks;
}
