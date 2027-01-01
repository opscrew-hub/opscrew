import {
  inspectSwarmAutoscaleHost,
  inspectSwarmHost,
  planSwarmDeploy,
  type SwarmHostFacts,
  swarmServiceVersions,
  swarmStackName,
} from "@opscrew/connector-ssh-host";
import { SWARM_GATE_SHA256 } from "@opscrew/controllers";
import { listText } from "@opscrew/core";
import { renderSwarmScalerRecipe } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  keptSwarmImageText,
  longRunning,
  type OwnSwarmPin,
  ownSwarmStack,
  parseSwarmReplicas,
  readOwnSwarmPin,
  runningServiceImages,
  SWARM_UNFINISHED,
  swarmVersionDifferences,
} from "../own/swarm";
import { connectOwnServer } from "../shared/own-server";
import type { HostDifference } from "./host";
import { ownSwarmAddonDifferences } from "./swarm-addons";
import type { DriftOptions, DriftReport } from "./types";

/** What is wrong with the Swarm itself, and where it is another than the one in `pin`. */
export function swarmPlaceDifferences(
  facts: SwarmHostFacts,
  pin: OwnSwarmPin | undefined,
): HostDifference[] {
  const differences: HostDifference[] = facts.findings.map((finding) => ({
    area: "server",
    title: "Docker Swarm manager state",
    detail: `${finding.message} ${finding.hint}`,
    restoredByProvision: false,
  }));
  if (pin === undefined || !facts.active || !facts.controlAvailable) return differences;
  if (facts.clusterId !== undefined && facts.clusterId !== pin.clusterId) {
    differences.push({
      area: "record",
      title: "Swarm cluster ID",
      detail: `Recorded cluster ID is ${pin.clusterId}, but SSH now reaches cluster ${facts.clusterId}.`,
      restoredByProvision: false,
    });
  }
  if (facts.nodeId !== undefined && facts.nodeId !== pin.dataNodeId) {
    differences.push({
      area: "record",
      title: "Swarm data-node pin",
      detail: `App data is pinned to node ${pin.dataNodeId}, but SSH now reaches node ${facts.nodeId}. OpsCrew never moves data silently.`,
      restoredByProvision: false,
    });
  }
  return differences;
}

/**
 * Read-only drift detection for an app deployed to the user's own Docker Swarm manager over SSH
 * (ADR 0045, T7507): inspects Swarm state, checks `.opscrew/own-swarm.json` cluster & data-node
 * pin, verifies `opscrew-<app>` stack presence and service replica health, and that the services run
 * the version of the last approved deploy ({@link swarmVersionDifferences}).
 */
export async function ownSwarmDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DriftOptions = {},
): Promise<DriftReport> {
  const checkedAt = deps.clock.now().toISOString();
  const session = await connectOwnServer(deps, {
    hostKey: options.hostKey,
    services: options.services?.own,
  });

  const facts = await inspectSwarmHost(session.remote);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect Docker Swarm manager for drift (read-only)",
    target: "own server",
    decision: "allow",
  });

  const pin = await readOwnSwarmPin(deps.paths);
  const differences = swarmPlaceDifferences(facts, pin);
  const notes: string[] = [];

  const stackName = swarmStackName(plan.app.name);
  const existingStack =
    facts.active && facts.controlAvailable
      ? facts.stacks.find((s) => s.name === stackName)
      : undefined;

  if (pin === undefined) {
    if (existingStack !== undefined) {
      differences.push({
        area: "record",
        title: "Swarm data-node pin (.opscrew/own-swarm.json)",
        detail: `Stack "${stackName}" exists on the Swarm, but .opscrew/own-swarm.json is missing on this computer. Restore {"clusterId", "dataNodeId"} from \`docker info\` on the manager that holds your volumes so provision does not treat it as a foreign stack.`,
        restoredByProvision: false,
      });
    } else {
      notes.push(
        "OpsCrew's local record of the Swarm cluster and data node (.opscrew/own-swarm.json) is missing; run `opscrew provision` to record it.",
      );
    }
  }

  let running: Record<string, string> | undefined;
  if (facts.active && facts.controlAvailable) {
    if (existingStack === undefined) {
      differences.push({
        area: "app",
        title: `Swarm stack "${stackName}"`,
        detail: `Stack "${stackName}" is missing from the Swarm manager. Run \`opscrew provision\` to redeploy it.`,
        restoredByProvision: true,
      });
    } else {
      const services = facts.services.filter((s) => s.stack === stackName);
      for (const svc of longRunning(plan, services)) {
        const parsed = parseSwarmReplicas(svc.replicas);
        if (parsed === undefined || parsed.desired === 0 || parsed.running < parsed.desired) {
          differences.push({
            area: "app",
            title: `Swarm service "${svc.name}"`,
            detail: `Service "${svc.name}" reports replicas ${svc.replicas} (expected all desired replicas running).`,
            restoredByProvision: false,
          });
        }
      }
      const read = await swarmServiceVersions(session.remote, stackName).catch(() => undefined);
      const versions = longRunning(plan, read ?? []);
      running = read && runningServiceImages(plan, stackName, versions, facts);
      if (running === undefined) {
        notes.push(
          `OpsCrew could not compare the images on your Docker Swarm: it could not read which ones the app's services run. On the manager, check that \`docker service ls\` and \`docker service inspect\` work for the services of the stack ${stackName}, then run \`opscrew drift\` again.`,
        );
      }
      const { differences: other, updating } = swarmVersionDifferences(
        stackName,
        versions,
        pin?.image,
      );
      for (const detail of other) {
        differences.push({
          area: "app",
          title: "Version on the Swarm",
          detail,
          restoredByProvision: true,
        });
      }
      if (pin?.unfinished === true) {
        differences.push({
          area: "app",
          title: "Unfinished deploy",
          detail: SWARM_UNFINISHED,
          restoredByProvision: true,
        });
      }
      if (updating.length > 0) notes.push(`Swarm still updates ${listText(updating)}.`);
    }
    if (facts.nodeId !== undefined) {
      const addons = await ownSwarmAddonDifferences(
        deps,
        plan,
        session.remote,
        facts,
        facts.nodeId,
      );
      differences.push(...addons.map((one) => ({ area: "app" as const, ...one })));
    }
    if ((facts.managers ?? 1) > 1) {
      notes.push(
        `Swarm cluster has ${facts.managers} managers; stateful services remain pinned to node ${facts.nodeId ?? "unknown"}.`,
      );
    }
    // B4: check Own Swarm autoscaler installation / recipe drift or stale leftover units.
    const hostAutoscale = await inspectSwarmAutoscaleHost(session.remote, plan.app.name);
    if (plan.scaling?.swarmAutoscale !== undefined) {
      const expectedRecipe = renderSwarmScalerRecipe(plan, {
        billing: "kept",
        monthlyTotal: plan.cost.monthly.amount,
        currency: plan.scaling.swarmAutoscale.monthlyBudgetCap.currency,
      });
      if (!hostAutoscale.hasTimer || !hostAutoscale.hasDropIn || !hostAutoscale.hasHelper) {
        differences.push({
          area: "app",
          title: `Swarm autoscaler (opscrew-swarm-autoscale@${plan.app.name})`,
          detail:
            "The Own Swarm autoscaler timer, drop-in, or helper script is missing or disabled on the manager. Run `opscrew provision` to install it.",
          restoredByProvision: true,
        });
      } else if (hostAutoscale.installedRecipeSha256 !== expectedRecipe.recipeSha256) {
        differences.push({
          area: "app",
          title: `Swarm autoscaler recipe (opscrew-swarm-autoscale@${plan.app.name})`,
          detail: `Installed recipe SHA-256 (${hostAutoscale.installedRecipeSha256 ?? "missing"}) does not match the current plan (${expectedRecipe.recipeSha256}). Run \`opscrew provision\` to update it.`,
          restoredByProvision: true,
        });
      } else if (hostAutoscale.installedGateSha256 !== SWARM_GATE_SHA256) {
        differences.push({
          area: "app",
          title: `Swarm autoscaler gate script (opscrew-swarm-autoscale@${plan.app.name})`,
          detail: `Installed gate script SHA-256 (${hostAutoscale.installedGateSha256 ?? "missing"}) does not match the current OpsCrew runtime (${SWARM_GATE_SHA256}). Run \`opscrew provision\` to update it.`,
          restoredByProvision: true,
        });
      }
    } else if (
      hostAutoscale.hasTimer ||
      hostAutoscale.hasDropIn ||
      hostAutoscale.installedRecipeSha256 !== undefined
    ) {
      differences.push({
        area: "app",
        title: `Swarm autoscaler (opscrew-swarm-autoscale@${plan.app.name})`,
        detail:
          "An Own Swarm autoscaler timer or recipe is still installed on the manager even though scaling.swarmAutoscale was removed from plan.yaml. Run `opscrew provision` to remove it.",
        restoredByProvision: true,
      });
    }
    if (facts.nodeId !== undefined) {
      const { rendered, configFiles, ports, images } = ownSwarmStack(
        plan,
        {},
        facts.nodeId,
        pin?.image,
        undefined,
        undefined,
        running,
      );
      for (const { title, service, from, to } of images.moved) {
        differences.push({
          area: "app",
          title: `Image of ${title} ${service}`,
          detail: `Runs ${from === to ? "an older build of " : ""}${from}; this release of OpsCrew has ${to}. \`opscrew provision\` moves it, and it restarts once.`,
          restoredByProvision: true,
        });
      }
      notes.push(...images.kept.map((kept) => keptSwarmImageText(kept, stackName)));
      const preflight = planSwarmDeploy(facts, {
        app: plan.app.name,
        stackContent: rendered.stack.content,
        configFiles,
        ports,
        ownedByOpsCrew: pin !== undefined,
      });
      const baseCodes = new Set(facts.findings.map((f) => f.code));
      for (const finding of preflight.findings) {
        if (baseCodes.has(finding.code)) continue;
        // Missing pin with existing stack is already reported above as a record difference.
        if (
          finding.code === "stack-name-taken" &&
          pin === undefined &&
          existingStack !== undefined
        ) {
          continue;
        }
        differences.push({
          area: "server",
          title: `Swarm deploy preflight (${finding.code})`,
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
    checkedAt,
    provider: "own",
    ...(notes.length > 0 ? { notes } : {}),
  };
}
