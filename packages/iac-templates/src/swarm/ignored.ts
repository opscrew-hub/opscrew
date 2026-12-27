/**
 * The plan's features that a server's setup carries and a Swarm stack has nothing for (#670). Each is
 * refused, never left out. `plan-fields.test.ts` lists every field of the plan, so a new one
 * has to be rendered, refused or explained there.
 */
import { listText } from "@opscrew/core";
import { companionsOf, type DeployPlan, linuxGsmOf, type PublicPort } from "@opscrew/plan-schema";
import { providerBucket } from "../infra/storage";
import { planFilePath } from "../workflow/shared";
import { isOwnSwarmPlan } from "./own";

/** One thing the plan asks for that the stack doesn't do, and what to do about it. */
export interface SwarmRefusal {
  problem: string;
  fix: string;
}

/** The addresses `security.sshAllowedCidrs` has when nobody limits it. */
const ANYWHERE = ["0.0.0.0/0", "::/0"];

const portsText = (ports: readonly PublicPort[]) =>
  listText(ports.map(({ port, protocol }) => `${port}/${protocol}`));

/** The add-ons of `plan` that are on, each with its title and its field. */
function addonsOn(plan: DeployPlan): { title: string; field: string }[] {
  const { beszel, grafanaCloud, monitoring } = plan.observability ?? {};
  return [
    { title: "Portainer", field: "portainer", on: plan.portainer?.enabled },
    { title: "Gitea", field: "gitea", on: plan.gitea?.enabled },
    { title: "Headscale", field: "headscale", on: plan.headscale?.enabled },
    { title: "Beszel", field: "observability.beszel", on: beszel?.enabled },
    {
      title: "Grafana Cloud",
      field: "observability.grafanaCloud",
      on: grafanaCloud?.enabled,
    },
    {
      title: "self-hosted monitoring",
      field: "observability.monitoring",
      on: monitoring?.enabled,
    },
  ].filter(({ on }) => on === true);
}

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
  const companions = companionsOf(plan);

  const appPorts = plan.app.publicPorts ?? [];
  if (appPorts.length > 0) {
    found.push({
      problem: `the public ${appPorts.length === 1 ? "port" : "ports"} ${portsText(appPorts)} (app.publicPorts), which OpsCrew doesn't open on a Swarm yet`,
      fix: `remove app.publicPorts from ${file} if the app works without ${appPorts.length === 1 ? "it" : "them"}`,
    });
  }
  for (const { name, publicPorts = [] } of companions) {
    if (publicPorts.length === 0) continue;
    found.push({
      problem: `the public ${publicPorts.length === 1 ? "port" : "ports"} ${portsText(publicPorts)} of the companion ${name} (companions → ${name} → publicPorts), which OpsCrew doesn't open on a Swarm yet`,
      fix: `remove publicPorts from the companion ${name} in ${file} if it works without ${publicPorts.length === 1 ? "it" : "them"}`,
    });
  }
  const inMemory = companions.filter(({ tmpfs = [] }) => tmpfs.length > 0).map(({ name }) => name);
  if (inMemory.length > 0) {
    found.push({
      problem: `folders in memory (tmpfs) of the ${inMemory.length === 1 ? "companion" : "companions"} ${listText(inMemory)}, which \`docker stack deploy\` ignores`,
      fix: `remove tmpfs from ${listText(inMemory)} in ${file}, and readOnlyRoot with it when it writes there`,
    });
  }
  if (plan.security.cloudflareAccess !== undefined) {
    found.push({
      problem:
        "a Cloudflare Access login (security.cloudflareAccess), which OpsCrew doesn't set up for an app on a Swarm, and it never serves the app without the login the plan asks for",
      fix: `protect the app another way, then remove security.cloudflareAccess from ${file}`,
    });
  }
  if (!ANYWHERE.every((range) => plan.security.sshAllowedCidrs.includes(range))) {
    found.push({
      problem:
        "SSH from some addresses only (security.sshAllowedCidrs), as OpsCrew changes no firewall of a Swarm's nodes",
      fix: `limit SSH in the nodes' own firewall and remove security.sshAllowedCidrs from ${file}`,
    });
  }
  const addons = addonsOn(plan);
  if (addons.length > 0) {
    const fields = addons.map(({ field }) => field);
    found.push({
      problem: `${listText(addons.map(({ title, field }) => `${title} (${field})`))}, which OpsCrew runs only beside an app on Docker Compose`,
      fix: `turn ${listText(fields)} off in ${file} (enabled: false)`,
    });
  }
  if (plan.network !== undefined) {
    found.push({
      problem: "a private network (network), which OpsCrew sets up only between servers of its own",
      fix: `remove network from ${file}`,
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
  if (plan.environment?.previews !== undefined) {
    found.push({
      problem:
        "previews of pull requests (environment.previews), which run only on a server with Docker Compose",
      fix: "add the preview environment on a server outside the Swarm",
    });
  }
  if ("edge" in plan.target && plan.target.edge !== undefined && plan.target.edge !== "caddy") {
    found.push({
      problem: `the web server ${plan.target.edge} (target.edge) in front of the app, where a Swarm stack always has Caddy`,
      fix: `set target.edge to caddy in ${file}`,
    });
  }
  if (!isOwnSwarmPlan(plan)) return found;
  // What provision does for a Swarm in Portainer, and for the user's own does not.
  if (providerBucket(plan) !== undefined) {
    found.push({
      problem:
        "a storage bucket (storage.objectStorage), which OpsCrew doesn't create for an app on your own Swarm",
      fix: `create the bucket yourself, list its settings as variables of the app (app.env) and remove storage.objectStorage from ${file}`,
    });
  }
  if (plan.cicd.deployTags.enabled) {
    found.push({
      problem:
        "a tag for each deploy (cicd.deployTags), as GitHub doesn't learn when your own Swarm runs a version",
      fix: `set cicd.deployTags.enabled to false in ${file}`,
    });
  }
  return found;
}
