/**
 * What may run on a Docker Swarm beside pull requests' previews (ADR 0026, its amendment of
 * 2026-12-30, term 6). Whoever breaks into the preview gate controls the whole Swarm, so production
 * never runs there, and another environment only by the user's explicit choice
 * (`previews.server.environment`). Both sides are checked: the previews' provision looks at what is
 * there, and every other environment's looks for previews.
 */
import {
  opscrewStackNames,
  PORTAINER_SWARM_ADDON_NAMES,
  type PreviewGateFacts,
  previewGateNames,
  swarmAddonStackName,
  swarmScalerStackName,
  swarmScheduleStackName,
} from "@opscrew/connector-portainer";
import { listText, type ProjectPaths, plural, upperFirst } from "@opscrew/core";
import { hasPreviewGate } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { appPaths } from "../apps/list";
import { type AppEnvironmentPlan, environmentText, repositoryEnvironments } from "../apps/names";
import { commandFlags } from "../environments/choice";
import { type PortainerConnection, readPortainerConnection } from "../shared";
import { refusedBeforeChange, sharedPreviewsOn } from "./host";

/** Portainer's own programs, without which there is no gate. */
const PORTAINER_IMAGE =
  /^(?:docker\.io\/)?portainer\/(?:portainer-ce|portainer-ee|agent)(?:[:@]|$)/;

/** What the gate's approval names beside the gate: everything it could reach. */
export interface GateNeighbours {
  /** The stacks that may stay beside it, sorted. */
  stacks: string[];
  /** Containers outside any stack, as "2 of redis:8". */
  containers: string[];
}

/** Where to put previews instead, as each refusal ends. */
const ELSEWHERE =
  "Give the previews a Docker Swarm of their own in your Portainer, or let them share one that runs only a test environment (previews.server.environment)";

/** Which Portainer environment is meant. */
type PortainerPlace = Pick<PortainerConnection, "url" | "environmentId">;

/**
 * The repository's other environments that are set up in the Portainer environment `place`, by what
 * this computer recorded: also those whose stack is stopped or not made yet.
 */
async function environmentsThere(
  paths: ProjectPaths,
  place: PortainerPlace,
): Promise<AppEnvironmentPlan[]> {
  const entries = await repositoryEnvironments(
    paths,
    {
      ...(paths.app === undefined ? {} : { app: paths.app }),
      environment: paths.environment,
    },
    { deployed: true },
  );
  const there: AppEnvironmentPlan[] = [];
  for (const entry of entries) {
    if (entry.plan?.target.provider !== "portainer") continue;
    const recorded = await readPortainerConnection(appPaths(paths, entry.app, entry.environment));
    if (recorded?.url === place.url && recorded.environmentId === place.environmentId) {
      there.push(entry);
    }
  }
  return there;
}

/**
 * Refuses previews in the Portainer environment `place` when the production environment of an app
 * of this repository is set up there; else returns the environments that are.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before any change.
 */
export async function requireNoProdBesidePreviews(
  paths: ProjectPaths,
  place: PortainerPlace,
  again: string,
): Promise<AppEnvironmentPlan[]> {
  const there = await environmentsThere(paths, place);
  const prod = there.find((entry) => entry.environment === "prod");
  if (prod === undefined) return there;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `${upperFirst(environmentText(prod))} is set up on this Docker Swarm, and previews never run beside production: whoever broke into the preview gate would control the whole Swarm.`,
    `${ELSEWHERE}, then run \`${again}\` again.`,
  );
}

/**
 * Refuses production (`opscrew env add prod`) in the Portainer environment `place` when an app of
 * this repository has its previews there. Provision looks at the Swarm itself
 * ({@link requireNoPreviewsOnSwarm}).
 * @throws OpsCrewError `PHASE_PRECONDITION`, before any change.
 */
export async function requireNoPreviewsBesideProd(
  paths: ProjectPaths,
  place: PortainerPlace,
  again: string,
): Promise<void> {
  const previews = (await environmentsThere(paths, place)).find(
    (entry) => entry.plan !== undefined && hasPreviewGate(entry.plan),
  );
  if (previews === undefined) return;
  const flags = await commandFlags(paths.root, previews.environment, previews.app);
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `${upperFirst(environmentText(previews))} runs pull requests' previews on this Docker Swarm, and production never runs beside them.`,
    `Give production another Docker Swarm, or remove the previews first with \`opscrew destroy${flags}\`, then run \`${again}\` again.`,
  );
}

/**
 * Refuses the Swarm of `connection` for the previews of `plan` unless nothing runs there but
 * Portainer itself, the previews and, by the user's choice, one other environment that isn't prod;
 * else says what is there (`facts`), for the approval.
 * @throws OpsCrewError `INVALID_INPUT` or `PHASE_PRECONDITION`, before any change.
 */
export async function requirePreviewSwarm(
  paths: ProjectPaths,
  plan: DeployPlan,
  input: { facts: PreviewGateFacts; connection: PortainerConnection; again: string },
): Promise<GateNeighbours> {
  const { facts, connection, again } = input;
  const then = `then run \`${again}\` again.`;
  const host = plan.environment?.previews?.server?.environment;
  if (host === "prod") {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      "Previews never run on prod's Docker Swarm: anyone who can push a branch would run code beside prod's data.",
      `${ELSEWHERE}, ${then}`,
    );
  }
  // Production by what this computer recorded, also while its stack is stopped or not made yet.
  const there = await requireNoProdBesidePreviews(paths, connection, again);
  const hostApp = there.find((entry) => entry.app === paths.app && entry.environment === host)?.plan
    ?.app.name;
  if (host !== undefined && hostApp === undefined) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `The previews are set to share ${host}'s Docker Swarm (environment.previews.server), and ${host} isn't on this Portainer environment.`,
      `Point both at the same Portainer environment, or leave previews.server out for a Swarm of the previews' own, ${then}`,
    );
  }
  const allowed = new Set(
    hostApp === undefined
      ? []
      : [
          ...opscrewStackNames(hostApp),
          swarmScheduleStackName(hostApp),
          swarmScalerStackName(hostApp),
          ...PORTAINER_SWARM_ADDON_NAMES.map((addon) => swarmAddonStackName(addon)),
        ],
  );
  const { previews } = previewGateNames(plan.app.name);
  const foreign = facts.others.filter(
    ({ name, images }) =>
      !allowed.has(name) &&
      !(images.length > 0 && images.every((image) => PORTAINER_IMAGE.test(image))),
  );
  if (foreign.length > 0) {
    const names = foreign.map(({ name }) => name);
    const alike = names.filter((name) => name.startsWith(previews));
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `This Docker Swarm also has ${listText(names.map((name) => `"${name}"`))}, and previews run pull requests' code: whoever broke into the preview gate would control ${names.length === 1 ? "it" : "them"} too.${alike.length === 0 ? "" : ` (${listText(alike)} ${alike.length === 1 ? "is" : "are"} named like a preview but ${alike.length === 1 ? "doesn't" : "don't"} carry OpsCrew's label.)`}`,
      `${ELSEWHERE}, or remove ${listText(names)} there, ${then}`,
    );
  }
  return {
    stacks: facts.others.map(({ name }) => name).sort(),
    containers: Object.entries(facts.containers)
      .filter(([image]) => !PORTAINER_IMAGE.test(image))
      .map(([image, count]) => `${plural(count, "container")} of ${image}`),
  };
}

/** The stacks that are always there where a Swarm runs previews, whichever way GitHub asks for them. */
const PREVIEWS_STACK = /^opscrew-([a-z0-9][a-z0-9-]*)-preview-(?:gate|edge)$/;

/** Whether the stack `name` says that its Swarm runs pull requests' previews. */
export function isPreviewsStack(name: string): boolean {
  return PREVIEWS_STACK.test(name) || name.startsWith("opscrew-preview-");
}

/**
 * Refuses the environment `paths` belong to on a Swarm that runs previews (`stacks`: the names of
 * what runs there): prod always, another one unless the app's previews chose its Swarm.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before any change.
 */
export async function requireNoPreviewsOnSwarm(
  paths: ProjectPaths,
  plan: DeployPlan,
  stacks: readonly string[],
  again: string,
): Promise<void> {
  const apps = stacks.flatMap((name) => PREVIEWS_STACK.exec(name)?.[1] ?? []);
  if (apps.length === 0) return;
  const shared =
    paths.environment === "prod" ? undefined : await sharedPreviewsOn(paths, paths.environment);
  const foreign = [...new Set(apps)].filter((app) => app !== shared?.plan.app.name).sort();
  if (foreign.length === 0) return;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `This Docker Swarm runs the previews of ${listText(foreign.map((app) => `"${app}"`))}, which run pull requests' code, and ${plan.app.name} would run beside them.`,
    paths.environment === "prod"
      ? `Give production another Docker Swarm, or remove those previews first with \`opscrew destroy\` for their environment, then run \`${again}\` again.`
      : `Give this environment another Docker Swarm, remove those previews first with \`opscrew destroy\` for their environment, or let the app's previews share this one (previews.server.environment), then run \`${again}\` again.`,
  );
}
