import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DesiredStacks, PortainerClient, PortainerFacts } from "@opscrew/connector-portainer";
import {
  listText,
  OpsCrewError,
  type ProjectPaths,
  sha256Hex,
  toPosixRelative,
  writeFileAtomic,
} from "@opscrew/core";
import {
  portainerStackName,
  portainerStackTemplatePath,
  portainerTarget,
  type RenderedFile,
  type RenderedSwarmStack,
  type RuntimeContext,
  renderSwarmStack,
  requireSwarmStackSupport,
  swarmAppVariable,
  swarmStackEnvKeys,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { parse } from "yaml";
import { z } from "zod";
import { originTlsHostnames } from "../provision/origin-tls";
import { planFile } from "../runners/words";

/**
 * A Portainer Swarm target as provision deploys it: the node that keeps the app's data (recorded
 * at the first deploy, {@link swarmDataNode}) and the stack Caddy's ACME email.
 */
export interface PortainerSwarm {
  dataNodeId: string;
  /** Its host name, which each call to Portainer about a container, volume or network names. */
  dataNodeName: string;
  acmeEmail?: string;
}

const PinSchema = z.strictObject({
  /** A Swarm node's id (`docker info` → `Swarm.NodeID`): 25 lower-case letters and digits. */
  dataNodeId: z.string().regex(/^[a-z0-9]{25}$/),
});

/**
 * `.opscrew/portainer-swarm.json`: the Swarm node the app's data stays on, recorded at its first
 * deploy (local, no secrets).
 */
export function swarmPinFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "portainer-swarm.json");
}

/**
 * The recorded data node, or `undefined` before the first deploy (no file). A file that cannot be
 * read or holds no node id stops: the data's node is then unknown, never "none yet".
 */
export async function readSwarmDataNode(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
): Promise<string | undefined> {
  const file = swarmPinFile(paths);
  const damaged = () =>
    new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew's record of the Swarm node that keeps your app's data (${toPosixRelative(paths.root, file)}) is damaged, so it cannot tell where the data is. Nothing was changed.`,
      {
        hint: `Write the node's id back into it as {"dataNodeId": "<id>"} (Portainer shows it under Swarm → the node that runs the app's database), then run the command again.`,
      },
    );
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw damaged();
  }
  try {
    return PinSchema.parse(JSON.parse(text)).dataNodeId;
  } catch {
    throw damaged();
  }
}

/** Records the node that keeps the app's data (the first deploy's; later ones write the same). */
export async function recordSwarmDataNode(
  paths: Pick<ProjectPaths, "stateDir">,
  dataNodeId: string,
): Promise<void> {
  const pin = PinSchema.parse({ dataNodeId });
  await writeFileAtomic(swarmPinFile(paths), `${JSON.stringify(pin, null, 2)}\n`);
}

/**
 * The Swarm node the stack pins the app's data to: the one recorded at the first deploy
 * ({@link swarmPinFile}), or before it the node Portainer reaches (`facts`, inspected with
 * `allowSwarm`). Swarm volumes stay on their node, so a plan whose node differs from the recorded
 * one is refused: its databases would start on empty volumes there. The hint says how to move the
 * data on purpose; `command` runs again.
 */
export async function swarmDataNode(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
  plan: DeployPlan,
  facts: Pick<PortainerFacts, "environment">,
  command: string,
): Promise<string> {
  const seen = facts.environment?.swarm?.nodeId;
  if (seen === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${planFile(plan)} deploys the app to a Docker Swarm, but Portainer's environment is not one now (its Docker info shows no Swarm). Nothing was changed.`,
      {
        hint: "If the environment left its Swarm, pick it again with `opscrew interview`, then run `opscrew design` and `opscrew provision`.",
      },
    );
  }
  const recorded = await readSwarmDataNode(paths);
  if (recorded === undefined || recorded === seen) return seen;
  const file = toPosixRelative(paths.root, swarmPinFile(paths));
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Your app's data is on the Swarm node ${recorded}, where OpsCrew first deployed it, but Portainer now reaches the node ${seen}. OpsCrew never moves the app's data to another node: its databases would start there on empty volumes. Nothing was changed.`,
    {
      hint: `Connect Portainer's environment to the node ${recorded} again, then run \`${command}\` again. To move the data on purpose: stop the app, copy its volumes (${portainerStackName(plan)}_…) to the node ${seen}, delete ${file}, then run \`${command}\`: it pins the data to the node Portainer reaches.`,
    },
  );
}

/** The Swarm node that keeps the app's data. */
export interface DataNode {
  id: string;
  /** Its host name, as {@link PortainerSwarm.dataNodeName}. */
  name: string;
}

/**
 * On a Docker Swarm in Portainer, the node that keeps the app's data: the recorded one, or on a
 * computer without that record the Swarm's one manager, which OpsCrew pins the data to. `undefined`
 * on a standalone environment. Stops when it can't tell, or Portainer can't reach the node: with
 * Portainer's agent on every node, a call that names none is answered by any of them.
 */
export async function appDataNode(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
  plan: DeployPlan,
  client: Pick<PortainerClient, "dockerInfo" | "swarmNodeName">,
): Promise<DataNode | undefined> {
  const { swarm, environmentId } = portainerTarget(plan.target);
  if (swarm !== true) return undefined;
  let id = await readSwarmDataNode(paths);
  if (id === undefined) {
    const { swarmNodeId, swarmManagers = 1 } = await client.dockerInfo(environmentId);
    if (swarmNodeId === undefined || swarmManagers > 1) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew has no record on this computer of the Swarm node that keeps your app's data (${toPosixRelative(paths.root, swarmPinFile(paths))}), and ${swarmNodeId === undefined ? "Portainer's environment shows no Swarm node" : `the Swarm has ${swarmManagers} managers, so it can't tell which one it is`}. Nothing was changed.`,
        {
          hint: "Run the command on the computer that deployed the app, or copy that file from it, then try again.",
        },
      );
    }
    id = swarmNodeId;
  }
  return { id, name: await client.swarmNodeName(environmentId, id) };
}

/**
 * On a Docker Swarm in Portainer (`target.swarm`), refuses what the Swarm stack does not do yet
 * (FR-7509, `requireSwarmStackSupport`), Cloudflare origin TLS to the stack's Caddy included.
 * Design runs it before it writes the plan and provision before its first request, so a plan never
 * reaches provision only to be refused there, and nothing is planned in Cloudflare for it.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming each feature and what to change.
 */
export function requireSwarmStack(plan: DeployPlan): void {
  const isPortainerSwarm = plan.target.provider === "portainer" && plan.target.swarm === true;
  const isOwnSwarm = plan.target.provider === "own" && plan.target.swarm === true;
  if (!isPortainerSwarm && !isOwnSwarm) return;
  // Own Swarm does not mount Cloudflare Origin TLS certificates into Caddy; when Cloudflare Access
  // is enabled with public access (`dns.proxied: true`), Cloudflare proxies to Caddy's ACME TLS
  // and `swarmCloudflareAccessWarnings` instructs the user to restrict origin ports 80/443 (FR-11313).
  const hostnames =
    isOwnSwarm && plan.security.cloudflareAccess !== undefined ? [] : originTlsHostnames(plan);
  requireSwarmStackSupport(plan, hostnames.length === 0 ? {} : { originTls: { hostnames } });
}

/**
 * The app's Swarm stack for Portainer: its settings files as `external` configs OpsCrew creates
 * first, the services that keep data pinned to `dataNodeId`, written where the deploy workflow
 * reads the stack template (`portainerStackTemplatePath`).
 */
export function portainerSwarmStack(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "acmeEmail" | "originTls">,
  dataNodeId: string,
): RenderedSwarmStack {
  return renderSwarmStack(plan, ctx, {
    configs: "external",
    dataNodeId,
    outputPath: portainerStackTemplatePath(plan),
  });
}

/** `files` with the stack template replaced by the Swarm stack `swarm`. */
export function withSwarmTemplate(
  files: RenderedFile[],
  swarm: RenderedSwarmStack,
): RenderedFile[] {
  const replaced = files.some((file) => file.path === swarm.stack.path);
  return replaced
    ? files.map((file) => (file.path === swarm.stack.path ? swarm.stack : file))
    : [...files, swarm.stack];
}

/**
 * The variables the Swarm stack's `Env` holds: exactly those its content names
 * (`swarmStackEnvKeys`), and the previous values a rotation holds (`held`), which the stack's
 * services take from the deploy's environment.
 */
export function swarmEnvKeys(swarm: RenderedSwarmStack, held: readonly string[] = []): string[] {
  return [...new Set([...swarmStackEnvKeys(swarm.stack.content), ...held])].sort();
}

/**
 * What `desired` (`desiredStacks`) changes for a Swarm: the SHA-256 of the stack file provision
 * commits (`stackSha256`, which the plan binds), the variables of the Swarm stack
 * ({@link swarmEnvKeys}), its configs by name and SHA-256, and the volumes it makes
 * (`opscrew-<app>_<name>`).
 */
export function withSwarmStack(
  desired: DesiredStacks,
  swarm: RenderedSwarmStack,
  held: readonly string[] = [],
): DesiredStacks {
  const document = parse(swarm.stack.content) as { volumes?: Record<string, unknown> } | null;
  const prefix = `opscrew-${desired.app}`;
  return {
    ...desired,
    stackSha256: sha256Hex(swarm.stack.content),
    envKeys: swarmEnvKeys(swarm, held),
    swarmConfigs: swarm.configs.map(({ name, sha256 }) => ({ name, sha256 })),
    volumes: Object.keys(document?.volumes ?? {}).map((name) => `${prefix}_${name}`),
  };
}

/** The contents of the Swarm stack's configs by name, which the stack plan's apply creates. */
export function swarmConfigContents(swarm: RenderedSwarmStack): Record<string, string> {
  return Object.fromEntries(swarm.configs.map(({ name, content }) => [name, content]));
}

/**
 * The Swarm stack's `Env`: each of its variables ({@link swarmEnvKeys}) from `values`. OpsCrew's
 * own variables (`values.opscrew`: the services' secrets, the database's login, the tunnel's
 * token) need a value, so a missing one never becomes an empty password (FR-7507); an app
 * variable (under its name in the stack, `swarmAppVariable`) without a production value is sent
 * empty, as for every Portainer stack. A variable
 * that is neither stops plainly. Never prints a value.
 */
export function swarmStackEnv(
  swarm: RenderedSwarmStack,
  values: {
    /** The app's values. */
    app: Readonly<Record<string, string>>;
    /** The names of the app's variables (`app.env`), set or not. */
    appNames: readonly string[];
    /** OpsCrew's own variables, `undefined` when this computer has no value. */
    opscrew: Readonly<Record<string, string | undefined>>;
  },
  held: readonly string[] = [],
): Record<string, string> {
  const env: Record<string, string> = {};
  const missing: string[] = [];
  const appNames = new Map(
    [...values.appNames, ...Object.keys(values.app)].map((name) => [swarmAppVariable(name), name]),
  );
  for (const key of swarmEnvKeys(swarm, held)) {
    if (Object.hasOwn(values.opscrew, key)) {
      const value = values.opscrew[key];
      if (value === undefined) missing.push(key);
      else env[key] = value;
      continue;
    }
    const name = appNames.get(key);
    if (name === undefined) missing.push(key);
    else env[key] = values.app[name] ?? "";
  }
  if (missing.length > 0) {
    throw new OpsCrewError(
      "INTERNAL",
      `OpsCrew has no value for ${listText(missing)}, which the app's Swarm stack names, so it sends none rather than an empty one. Nothing in Portainer was changed.`,
    );
  }
  return env;
}
