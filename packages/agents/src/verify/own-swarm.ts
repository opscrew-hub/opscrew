import {
  inspectSwarmHost,
  swarmServiceVersions,
  swarmStackName,
  swarmStackState,
} from "@opscrew/connector-ssh-host";
import type { CheckResult, FetchLike } from "@opscrew/contracts";
import { listText } from "@opscrew/core";
import { swarmOneShots } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import {
  longRunning,
  parseSwarmReplicas,
  readOwnSwarmPin,
  SWARM_UNFINISHED,
  swarmVersionDifferences,
} from "../own/swarm";
import { oneShotResults } from "../own/swarm-stages";
import type { OwnServerServices } from "../provision/types";
import { checkResult, summarizeChecks } from "../shared";
import { connectOwnServer } from "../shared/own-server";
import { accessChecks } from "./access";
import { reportChecks, verifyHosts } from "./checks";
import { docker32BitChecks } from "./docker-32bit";

/**
 * Read-only verification checks for an app deployed to the user's own Docker Swarm manager
 * over SSH (ADR 0045, T7507):
 * - Confirms the server is an active Swarm manager with cluster and node IDs.
 * - Confirms the recorded `.opscrew/own-swarm.json` pin matches the inspected cluster and node.
 * - Confirms the `opscrew-<app>` stack exists and all of its services have their desired replicas running.
 * - Confirms the app's services run the version of the last approved deploy, and no update of a
 *   service failed ({@link swarmVersionDifferences}).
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

  checks.push(
    ...(await docker32BitChecks(
      deps,
      plan,
      async () => session.remote,
      await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app),
    )),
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
        { remediation: "Run `opscrew provision` to record the cluster and data-node pin." },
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
            "Reconnect OpsCrew to the manager node that holds your app's volumes, or move volumes intentionally before re-pinning.",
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
        `Stack "${stackName}" is not present on the manager.`,
        { remediation: "Run `opscrew provision` to deploy the Swarm stack." },
      ),
    );
    return checks;
  }

  const services = facts.services.filter((s) => s.stack === stackName);
  const unhealthy = longRunning(plan, services).filter((s) => {
    const parsed = parseSwarmReplicas(s.replicas);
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

  const versions = longRunning(plan, await swarmServiceVersions(session.remote, stackName));
  const { differences, updating } = swarmVersionDifferences(stackName, versions, pin?.image);
  const title = "Version on the Swarm";
  if (differences.length > 0) {
    checks.push(
      checkResult(
        "swarm-version",
        title,
        "high",
        "fail",
        `The stack doesn't run what the last deploy was approved for. ${differences.join(" ")}`,
        {
          remediation: `Run \`docker stack ps ${stackName} --no-trunc\` on the Swarm manager and \`opscrew logs\` to see why the new version didn't start. Fix it, push, and run \`opscrew provision\` once the workflow has built the image.`,
        },
      ),
    );
  } else if (updating.length > 0) {
    checks.push(
      checkResult(
        "swarm-version",
        title,
        "medium",
        "warn",
        `Swarm still updates ${listText(updating)}.`,
        { remediation: "Run `opscrew verify` again in a few minutes." },
      ),
    );
  } else {
    const what =
      pin?.image === undefined
        ? "No update of a service failed."
        : "The app's services run the version of the last approved deploy, and no update of a service failed.";
    checks.push(checkResult("swarm-version", title, "info", "pass", what));
  }

  if (swarmOneShots(plan).length > 0) {
    const state = (await swarmStackState(session.remote, stackName)) ?? [];
    const failed = oneShotResults(plan, stackName, state).filter(({ ok }) => !ok);
    const stopped = [
      ...(pin?.unfinished === true ? [SWARM_UNFINISHED] : []),
      ...failed.map(({ text }) => `${text}.`),
    ];
    const setup = "One-time setup and release command";
    checks.push(
      stopped.length > 0
        ? checkResult("swarm-setup", setup, "high", "fail", stopped.join(" "), {
            remediation:
              "`opscrew logs --service <name>` shows what it said. Fix it, then run `opscrew provision` again.",
          })
        : checkResult("swarm-setup", setup, "info", "pass", "Each one-time setup is done."),
    );
  }

  return checks;
}

/**
 * Standalone `opscrew verify` path for an own Docker Swarm target (T7507, ADR 0045):
 * runs read-only Swarm manager/pin/stack checks without executing standalone Compose host/edge/tfvars checks.
 * With `security.cloudflareAccess` it also asks the app's hostnames whether Access is in front of them.
 */
export async function verifyOwnSwarm(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: {
    hostKey?: string | undefined;
    own?: OwnServerServices | undefined;
    fetch?: FetchLike | undefined;
    timeoutMs?: number | undefined;
  } = {},
) {
  const checks = await verifyOwnSwarmStack(deps, plan, options);
  checks.push(
    ...(await accessChecks(plan, verifyHosts(plan), {
      fetch: options.fetch ?? deps.fetch,
      timeoutMs: options.timeoutMs,
      flag: await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app),
    })),
  );
  const say = (text: string) => deps.redactor.redact(text);
  reportChecks(deps.reporter, checks, say);
  const passed = checks.every((check) => check.status !== "fail");
  return {
    passed,
    checks,
    summary: summarizeChecks(checks),
    plan,
    ...(plan.dns.domain !== undefined ? { url: `https://${plan.dns.domain}` } : {}),
  };
}
