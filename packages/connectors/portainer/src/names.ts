import { ENVIRONMENT_NAME_PATTERN, OpsCrewError } from "@opscrew/core";
import { z } from "zod";

/** The Compose label that names a container's or volume's project (Portainer's stack name). */
export const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";
/** The Compose label that names a container's service in its project. */
export const COMPOSE_SERVICE_LABEL = "com.docker.compose.service";
/** The Compose label of a one-off container (`docker compose run`): `True`. */
export const COMPOSE_ONEOFF_LABEL = "com.docker.compose.oneoff";

/**
 * Prod's branch of the app's repository, which Portainer builds the app stack from (research R5);
 * another environment's is `opscrew-deploy-<env>` ({@link isDeployBranch}).
 */
export const DEPLOY_BRANCH = "opscrew-deploy";
/** Prod's full reference, as Portainer stores it. */
export const DEPLOY_REFERENCE = `refs/heads/${DEPLOY_BRANCH}`;

/** A deploy branch OpsCrew writes: prod's `opscrew-deploy`, or `opscrew-deploy-<env>`. */
export type DeployBranch = typeof DEPLOY_BRANCH | `${typeof DEPLOY_BRANCH}-${string}`;

/**
 * True for an OpsCrew deploy branch: `opscrew-deploy` (prod), or `opscrew-deploy-<env>` with a
 * valid environment name other than `prod` (iac-templates' `portainerDeployBranch`).
 */
export function isDeployBranch(branch: string): branch is DeployBranch {
  if (branch === DEPLOY_BRANCH) return true;
  const prefix = `${DEPLOY_BRANCH}-`;
  if (!branch.startsWith(prefix)) return false;
  const environment = branch.slice(prefix.length);
  return environment !== "prod" && ENVIRONMENT_NAME_PATTERN.test(environment);
}

/** True for the full reference of an OpsCrew deploy branch (`refs/heads/opscrew-deploy…`). */
export function isDeployReference(reference: string): boolean {
  const heads = "refs/heads/";
  return reference.startsWith(heads) && isDeployBranch(reference.slice(heads.length));
}

/** The compose file on the deploy branch. */
export const DEPLOY_COMPOSE_FILE = "compose.yaml";

/** The OpsCrew app name stacks derive from: plan-schema's rule (1 to 41 characters). */
export const AppNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, {
  message: "must be 1 to 41 lower-case letters, digits and dashes, starting with a letter or digit",
});

/** A name OpsCrew gives a stack or registry entry: always `opscrew-…`. */
export const OpsCrewNameSchema = z.string().regex(/^opscrew-[a-z0-9][a-z0-9-]{0,60}$/, {
  message: "must be a name OpsCrew gives (opscrew-<app>…)",
});

/** A Docker volume name. */
export const VolumeNameSchema = z
  .string()
  .max(255)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, { message: "must be a Docker volume name" });

/** A Docker Swarm config's name: up to 64 letters, digits, `-`, `_` and `.`. */
export const SwarmConfigNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}[a-zA-Z0-9]$/, {
    message: "must be a Swarm config name",
  });

/**
 * The label OpsCrew sets on each Swarm config it creates, its value the app's name: removal takes
 * only configs labelled with the app, since `opscrew-shop-` also starts `shop-api`'s config names.
 */
export const OPSCREW_APP_LABEL = "opscrew.app";

/** The label that names a Swarm stack's services, networks and volumes (`docker stack deploy`). */
export const SWARM_STACK_LABEL = "com.docker.stack.namespace";
/** The label Swarm gives a task's container: the service it is of (`<stack>_<service>`). */
export const SWARM_SERVICE_LABEL = "com.docker.swarm.service.name";
/** The label Swarm gives a task's container: the id of the node it runs on. */
export const SWARM_NODE_LABEL = "com.docker.swarm.node.id";

/** What a scheduled drill's scratch volume's name ends with (iac-templates': `<service>_drill`). */
const DRILL_SCRATCH_SUFFIX = "_drill";

/**
 * True for a scheduled drill's scratch volume of the app stack `stack`: `<stack>_<service>_drill`
 * (a service's name, as plan-schema has it), empty between the drill's runs. No service's data
 * volume is named so.
 */
export function isDrillScratchVolume(stack: string, name: string): boolean {
  const service = name.slice(stack.length + 1, -DRILL_SCRATCH_SUFFIX.length);
  return (
    name.startsWith(`${stack}_`) &&
    name.endsWith(DRILL_SCRATCH_SUFFIX) &&
    /^[a-z][a-z0-9-]*$/.test(service)
  );
}

/**
 * The stacks OpsCrew creates for one app, by role, in the order its record lists them: the stack
 * plan change that manages each, and what its name adds to `opscrew-<app>` (research R6).
 */
export const ROLES = {
  app: { change: "app-stack", suffix: "" },
  updater: { change: "updater-stack", suffix: "-updater" },
  "tunnel-connector": { change: "tunnel-connector-stack", suffix: "-portainer-tunnel" },
} as const;
export type Role = keyof typeof ROLES;
/** The roles in record order. */
export const ROLE_NAMES = Object.keys(ROLES) as [Role, ...Role[]];

/**
 * The stacks beside the app's while it moves to another Cloudflare account (feature 028), by the
 * stack plan change that manages each, and what its name adds to `opscrew-<app>`: the new
 * account's tunnel connector (web mode `tunnel`) and its connector to Portainer's webhook (redeploy
 * `cloudflare`). OpsCrew keeps no record of them: they are found by name.
 */
export const NEXT_STACKS = {
  "tunnel-next-stack": "-tunnel-next",
  "tunnel-connector-next-stack": "-portainer-tunnel-next",
} as const;
export type NextStackChangeId = keyof typeof NEXT_STACKS;
/** The beside stacks' changes, in the order a plan lists them. */
export const NEXT_STACK_CHANGE_IDS = Object.keys(NEXT_STACKS) as [
  NextStackChangeId,
  ...NextStackChangeId[],
];

/** The name of the app's beside stack that `change` manages. */
export function nextStackName(app: string, change: NextStackChangeId): string {
  return `${opscrewNames(app).app}${NEXT_STACKS[change]}`;
}

/** The names of everything OpsCrew creates in Portainer for one app (research R6). */
export interface OpsCrewNames {
  /** The app's Git stack (and its Compose project): `opscrew-<app>`. */
  app: string;
  /** The updater stack: `opscrew-<app>-updater`. */
  updater: string;
  /** The Cloudflare connector stack for redeploys through Access: `opscrew-<app>-portainer-tunnel`. */
  tunnelConnector: string;
  /** The registry entry for the app's image: `opscrew-<app>`. */
  registry: string;
}

/** OpsCrew's names for an app; pass `Object.values(...)` minus `registry` to `inspectPortainer`. */
export function opscrewNames(app: string): OpsCrewNames {
  const valid = AppNameSchema.safeParse(app);
  if (!valid.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The app name is not one OpsCrew can name Portainer stacks after.",
      {
        hint: "Use 1 to 41 lower-case letters, digits and dashes, starting with a letter or digit (the app name in opscrew/plan.yaml).",
      },
    );
  }
  const base = `opscrew-${valid.data}`;
  return {
    app: base,
    updater: stackName({ app: base }, "updater"),
    tunnelConnector: stackName({ app: base }, "tunnel-connector"),
    registry: base,
  };
}

/** The name of the app's stack of `role`. */
export function stackName(names: Pick<OpsCrewNames, "app">, role: Role): string {
  return `${names.app}${ROLES[role].suffix}`;
}

/** The stack names `inspectPortainer` should look for, for one app. */
export function opscrewStackNames(app: string): string[] {
  const names = opscrewNames(app);
  return ROLE_NAMES.map((role) => stackName(names, role));
}

/** Suffix for a Swarm app's static non-Git autoscaler stack: `opscrew-<app>-scaler`. */
export const SWARM_SCALER_STACK_SUFFIX = "-scaler";

/** Header marker proving a Portainer Swarm scaler stack was created and is managed by OpsCrew. */
export const SWARM_SCALER_MANAGED_MARKER = "# OpsCrew-Managed: swarm-scaler";

/** Static non-Git Swarm autoscaler stack name for `app`: `opscrew-<app>-scaler`. */
export function swarmScalerStackName(app: string): string {
  return `${opscrewNames(app).app}${SWARM_SCALER_STACK_SUFFIX}`;
}

/**
 * The label every service and volume of a pull request's preview carries, its value the app's name
 * (iac-templates' `SWARM_PREVIEW_LABEL`).
 */
export const PREVIEW_LABEL = "dev.opscrew.preview";

/** Header marker of the stack of a preview gate (iac-templates' `PREVIEW_GATE_MANAGED_MARKER`). */
export const PREVIEW_GATE_MARKER = "# OpsCrew-Managed: swarm-preview-gate";

/** What one app's preview gate is named in Portainer and on the Swarm (feature 113, plan.md D7). */
export interface PreviewGateNames {
  /** The gate's static stack. */
  stack: string;
  /** What each of its Swarm configs' names starts with. */
  configs: string;
  /** What each preview's stack is named, before the pull request's number. */
  previews: string;
  /** The service with access to Docker, as Swarm names it. */
  runner: string;
}

/** The names of `app`'s preview gate. */
export function previewGateNames(app: string): PreviewGateNames {
  const base = opscrewNames(app).app;
  const stack = `${base}-preview-gate`;
  return {
    stack,
    configs: `${base}-gate-`,
    previews: `${base}-pr-`,
    runner: `${stack}_runner`,
  };
}

/**
 * `names` and, for every app whose stacks (`opscrewStackNames`) are all in it, the names of its
 * beside stacks ({@link NEXT_STACKS}), which `inspectPortainer` then reads too.
 */
export function withNextStackNames(names: ReadonlySet<string>): Set<string> {
  const all = new Set(names);
  for (const name of names) {
    const app = name.slice("opscrew-".length);
    if (!AppNameSchema.safeParse(app).success) continue;
    if (!opscrewStackNames(app).every((stack) => names.has(stack))) continue;
    for (const change of NEXT_STACK_CHANGE_IDS) all.add(nextStackName(app, change));
    all.add(swarmScalerStackName(app));
  }
  return all;
}
