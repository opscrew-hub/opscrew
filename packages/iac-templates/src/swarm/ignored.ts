/**
 * The plan's features that a server's setup carries and a Swarm stack has nothing for (#670). Each is
 * refused, never left out. `plan-fields.test.ts` lists every field of the plan, so a new one
 * has to be rendered, refused or explained there.
 */
import { listText } from "@opscrew/core";
import { type DeployPlan, linuxGsmOf, snapshotOffsiteOf } from "@opscrew/plan-schema";
import { planFilePath } from "../workflow/shared";
import { portainerSwarmPortainerAddonRefusal } from "./addons";
import { portainerSwarmPreviewsRefusal } from "./previews";

/** One thing the plan asks for that the stack doesn't do, and what to do about it. */
export interface SwarmRefusal {
  problem: string;
  fix: string;
}

/** The addresses `security.sshAllowedCidrs` has when nobody limits it. */
const ANYWHERE = ["0.0.0.0/0", "::/0"];

/** The parts of `scaling` that `plan` turns on (excluding `swarmAutoscale`, which Swarm renders). */
function scalingOn(plan: DeployPlan): string[] {
  const { canary, swarmAutoscale: _swarmAutoscale, ...rest } = plan.scaling ?? {};
  return [
    ...Object.entries(rest)
      .filter(([, value]) => value !== undefined)
      .map(([name]) => `scaling.${name}`),
    ...(canary?.enabled === true ? ["scaling.canary"] : []),
  ];
}

/** The settings of `plan`'s add-ons that their stacks on a Swarm (`addons.ts`) have nothing for. */
function ignoredByAddonStacks(plan: DeployPlan): SwarmRefusal[] {
  const file = planFilePath(plan);
  const found: SwarmRefusal[] = [];
  const { beszel, monitoring } = plan.observability ?? {};
  for (const [field, name, settings] of [
    ["observability.beszel", "Beszel's", beszel],
    ["portainer", "the Portainer add-on's", plan.portainer],
  ] as const) {
    if (settings?.enabled !== true || settings.access !== "subdomain") continue;
    found.push({
      problem: `${name} dashboard on a subdomain (${field}.access: "subdomain"), as an add-on's dashboard on a Swarm listens only on the data node's own 127.0.0.1`,
      fix: `set ${field}.access to "local" in ${file}, remove its hostname and allowedEmails, and open it through an SSH tunnel to the data node`,
    });
  }
  if (monitoring?.enabled === true && monitoring.where.kind !== "app") {
    found.push({
      problem: `monitoring on a server of its own (observability.monitoring.where.kind: "${monitoring.where.kind}"), as a Swarm runs it as a stack beside the app`,
      fix: `set observability.monitoring.where to { kind: app } in ${file}`,
    });
  }
  const { gitea } = plan;
  if (gitea?.enabled === true && gitea.database !== "sqlite") {
    found.push({
      problem: `Gitea with a database server of its own (gitea.database: "${gitea.database}"), as its stack on a Swarm keeps everything in Gitea's own SQLite file`,
      fix: `set gitea.database to "sqlite" in ${file}`,
    });
  }
  if (gitea?.enabled === true && gitea.appIntegration.enabled) {
    found.push({
      problem:
        "Gitea connected to the app (gitea.appIntegration.enabled: true): OpsCrew makes no token or webhook in a Swarm's Gitea",
      fix: `set gitea.appIntegration.enabled to false in ${file}, and make the app's token in Gitea yourself`,
    });
  }
  return found;
}

/** What `plan` asks for that a Swarm stack has nothing for. */
export function ignoredByStack(plan: DeployPlan): SwarmRefusal[] {
  const file = planFilePath(plan);
  const found: SwarmRefusal[] = [];

  if (!ANYWHERE.every((range) => plan.security.sshAllowedCidrs.includes(range))) {
    found.push({
      problem:
        "SSH from some addresses only (security.sshAllowedCidrs), as OpsCrew changes no firewall of a Swarm's nodes",
      fix: `limit SSH in the nodes' own firewall and remove security.sshAllowedCidrs from ${file}`,
    });
  }
  const portainerAddonRefusal = portainerSwarmPortainerAddonRefusal(plan);
  if (portainerAddonRefusal !== undefined) {
    found.push(portainerAddonRefusal);
  }
  found.push(...ignoredByAddonStacks(plan));
  if (plan.network !== undefined) {
    found.push({
      problem:
        "a private network (network): a Docker Swarm already provides private overlay networks across all its nodes",
      fix: `remove network from ${file} (and set target.overlayEncrypted: true if you want IPsec encryption between nodes)`,
    });
  }
  const scaling = scalingOn(plan);
  if (scaling.length > 0) {
    found.push({
      problem: `${listText(scaling)}, as the Swarm places and restarts the app's copies itself`,
      fix: `remove scaling from ${file}`,
    });
  }
  if (linuxGsmOf(plan) !== undefined) {
    found.push({
      problem:
        'a bare-metal LinuxGSM game server (gameServer.runtime: "linuxgsm"), which installs host OS packages and systemd units rather than running in a Docker Swarm stack',
      fix: `set gameServer.runtime to "docker" in ${file} for a containerized game server on Swarm, or deploy to a standalone Linux server`,
    });
  }
  if (plan.gameServer?.agent?.enabled === true) {
    found.push({
      problem:
        "the game-server action agent (gameServer.agent.enabled: true), which is not supported on a Docker Swarm yet",
      fix: `set gameServer.agent.enabled to false (or remove gameServer.agent) in ${file} to run the containerized game on Swarm, or deploy to a standalone server`,
    });
  }
  if (snapshotOffsiteOf(plan) !== undefined) {
    found.push({
      problem:
        "a copy of its snapshots off the server (snapshots.offsite), which OpsCrew makes on no Docker Swarm yet",
      fix: `turn the copy off with \`opscrew snapshot offsite off\` (snapshots.offsite in ${file}) and copy the snapshots off the Swarm's data node yourself`,
    });
  }
  const previewsRefusal = portainerSwarmPreviewsRefusal(plan);
  if (previewsRefusal !== undefined) {
    found.push(previewsRefusal);
  }
  return found;
}
