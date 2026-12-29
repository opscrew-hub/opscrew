/**
 * The plan's features that a server's setup carries and a Swarm stack has nothing for (#670). Each is
 * refused, never left out. `plan-fields.test.ts` lists every field of the plan, so a new one
 * has to be rendered, refused or explained there.
 */
import { listText } from "@opscrew/core";
import { type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";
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

/** The parts of `scaling` that `plan` turns on. */
function scalingOn(plan: DeployPlan): string[] {
  const { canary, ...rest } = plan.scaling ?? {};
  return [
    ...Object.entries(rest)
      .filter(([, value]) => value !== undefined)
      .map(([name]) => `scaling.${name}`),
    ...(canary?.enabled === true ? ["scaling.canary"] : []),
  ];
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
  if (linuxGsmOf(plan) !== undefined || plan.gameServer?.agent?.enabled === true) {
    found.push({
      problem:
        "a game server's settings (gameServer), whose agent and LinuxGSM need a server outside a Swarm",
      fix: `remove gameServer from ${file}`,
    });
  }
  const previewsRefusal = portainerSwarmPreviewsRefusal(plan);
  if (previewsRefusal !== undefined) {
    found.push(previewsRefusal);
  }
  return found;
}
