/**
 * What may run on a Docker Swarm beside pull requests' previews (ADR 0026, its amendment of
 * 2026-12-30, term 6). Whoever breaks into the preview gate controls the whole Swarm, so production
 * never runs there, and another environment only by the user's explicit choice
 * (`previews.server.environment`). Both sides are checked: the previews' provision looks at what is
 * there, and every other environment's looks for previews.
 */

import { join } from "node:path";
import {
  opscrewStackNames,
  PORTAINER_SWARM_ADDON_NAMES,
  type PreviewGateFacts,
  previewGateNames,
  swarmAddonStackName,
  swarmScalerStackName,
  swarmScheduleStackName,
} from "@opscrew/connector-portainer";
import {
  exists,
  listText,
  type ProjectPaths,
  plural,
  tfstateFile,
  toPosixRelative,
  upperFirst,
} from "@opscrew/core";
import { hasPreviewGate, previewGateStackName, previewRecipeDir } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { appPaths } from "../apps/list";
import {
  type AppEnvironmentPlan,
  environmentText,
  repositoryEnvironments,
  selfOf,
} from "../apps/names";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { environmentDeployed } from "../environments/list";
import { planFile } from "../runners/words";
import { hasState, type PortainerConnection, readPortainerConnection } from "../shared";
import { stateHoldsNothing } from "../shared/infra-state";
import { previewGateTokenFile } from "./gate-tokens";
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

/** An environment of the repository, with its files on this computer. */
interface EnvironmentThere extends AppEnvironmentPlan {
  own: ProjectPaths;
}

/**
 * The repository's other environments whose connection on this computer is the Portainer environment
 * `place`, set up or only designed. With `lenient`, one whose plan isn't valid stops nothing and
 * comes without it.
 */
async function environmentsThere(
  paths: ProjectPaths,
  place: PortainerPlace,
  options: { lenient?: true } = {},
): Promise<EnvironmentThere[]> {
  const entries = await repositoryEnvironments(paths, selfOf({ paths }), {
    deployed: true,
    ...options,
  });
  const there: EnvironmentThere[] = [];
  for (const entry of entries) {
    const own = appPaths(paths, entry.app, entry.environment);
    const recorded = await readPortainerConnection(own);
    if (recorded?.url === place.url && recorded.environmentId === place.environmentId) {
      there.push({ ...entry, own });
    }
  }
  return there;
}

/** Whether `plan`'s app is destroyed and only the data it kept (`paths`' record) is still there. */
async function onlyDataLeft(paths: ProjectPaths, plan: DeployPlan): Promise<boolean> {
  if (plan.deployment.destroyedAt === undefined) return false;
  const created = (await readPortainerConnection(paths))?.created;
  return (created?.volumes.length ?? 0) > 0 && created?.stacks.length === 0;
}

/**
 * Refuses previews in the Portainer environment `place` when the production environment of an app
 * of this repository is set up there, by what OpsCrew recorded: also while its stack is stopped or
 * its first run stopped half-way, and once it is destroyed for as long as its data is kept there
 * (`opscrew destroy` without `--delete-data`). One that is gone with its data, or only designed,
 * holds up nothing. Else returns the environments that are there.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before any change.
 */
export async function requireNoProdBesidePreviews(
  paths: ProjectPaths,
  place: PortainerPlace,
  again: string,
): Promise<AppEnvironmentPlan[]> {
  const there = (await environmentsThere(paths, place)).filter(
    ({ plan }) => plan?.target.provider === "portainer",
  );
  for (const { own, plan, ...entry } of there) {
    if (entry.environment !== "prod" || plan === undefined) continue;
    if (!(await environmentDeployed(own, plan))) continue;
    if (await onlyDataLeft(own, plan)) {
      const flags = await commandFlags(paths.root, entry.environment, entry.app);
      throw refusedBeforeChange(
        "PHASE_PRECONDITION",
        `${upperFirst(environmentText(entry))} was destroyed, but its data is still on this Docker Swarm, and previews never run beside production's data: whoever broke into the preview gate would control the whole Swarm.`,
        `Give the previews a Docker Swarm of their own in your Portainer, or delete that data for good with \`opscrew destroy${flags} --delete-data\`, then run \`${again}\` again.`,
      );
    }
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${upperFirst(environmentText(entry))} is set up on this Docker Swarm, and previews never run beside production: whoever broke into the preview gate would control the whole Swarm.`,
      `${ELSEWHERE}, then run \`${again}\` again.`,
    );
  }
  return there;
}

/**
 * Refuses production (`opscrew env add prod`) in the Portainer environment `place` when an app of
 * this repository has its previews set up there. Provision looks at the Swarm itself
 * ({@link requireNoPreviewsOnSwarm}). Another environment's plan that isn't valid stops production
 * only when this computer set a preview gate up for it.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before any change.
 */
export async function requireNoPreviewsBesideProd(
  paths: ProjectPaths,
  place: PortainerPlace,
  again: string,
): Promise<void> {
  for (const { own, plan, ...entry } of await environmentsThere(paths, place, { lenient: true })) {
    // Also a gate that is still there while its plan has no previews any more.
    const there =
      plan !== undefined && hasPreviewGate(plan)
        ? await environmentDeployed(own, plan)
        : await gateSetUpHere(own, plan);
    if (!there) continue;
    const flags = await commandFlags(paths.root, entry.environment, entry.app);
    const readable =
      plan === undefined
        ? ` (its plan, ${toPosixRelative(paths.root, own.files.plan)}, isn't valid now: put it back as it was before that)`
        : "";
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${upperFirst(environmentText(entry))} runs pull requests' previews on this Docker Swarm, and production never runs beside them.`,
      `Give production another Docker Swarm, or remove the previews first with \`opscrew destroy${flags}\`${readable}, then run \`${again}\` again.`,
    );
  }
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
  // Production by what OpsCrew recorded, also while its stack is stopped.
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

/**
 * Whether this computer set up the preview gate of `paths`' environment, or began to, and didn't
 * remove it: it keeps the gate's token, and the state of the tunnel that comes before the gate. A run
 * that only planned leaves the token alone, and nothing to remove; so does one after
 * `opscrew destroy`, which leaves an empty state and says so in the plan (`destroyedAt`; an apply
 * takes that out before it starts).
 */
async function gateSetUpHere(paths: ProjectPaths, plan: DeployPlan | undefined): Promise<boolean> {
  return (
    plan?.deployment.destroyedAt === undefined &&
    (await exists(previewGateTokenFile(paths).file)) &&
    (await hasState(paths)) &&
    !(await stateHoldsNothing(tfstateFile(paths)))
  );
}

/**
 * The gate's stack file in the repository, when another computer may have set the gate up: it is
 * there, and this one keeps neither the gate's token nor a state of the environment.
 */
async function gateSetUpElsewhere(
  paths: ProjectPaths,
  plan: DeployPlan,
): Promise<string | undefined> {
  if (plan.deployment.destroyedAt !== undefined || (await hasState(paths))) return undefined;
  if (await exists(previewGateTokenFile(paths).file)) return undefined;
  const file = `${previewRecipeDir(plan)}/gate/swarm-stack.yaml`;
  return (await exists(join(paths.root, file))) ? file : undefined;
}

/**
 * Refuses to go on with an environment whose preview gate is still set up, or may be, while its plan
 * has no previews any more: nothing but `opscrew destroy` with the previews in the plan removes the
 * gate, which has full access to the Swarm. What tells is its stack among `stacks`, the names of
 * what runs there, what this computer keeps for it, or its file in the repository. `again` is the
 * command that waits for that.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before any change.
 */
export async function requireNoStrandedGate(
  paths: ProjectPaths,
  plan: DeployPlan,
  { stacks = [], again }: { stacks?: readonly string[]; again?: string } = {},
): Promise<void> {
  if (hasPreviewGate(plan)) return;
  const gate = previewGateStackName(plan.app.name);
  const runs = stacks.includes(gate);
  const elsewhere = runs ? undefined : await gateSetUpElsewhere(paths, plan);
  if (!runs && elsewhere === undefined && !(await gateSetUpHere(paths, plan))) return;
  const file = planFile(plan);
  const flags = await commandFlags(paths.root, paths.environment, paths.app);
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `The preview gate of ${paths.environment} ${runs ? "is still" : "may still be"} set up (the stack ${gate} on your Docker Swarm, with full access to it), and ${file} doesn't have its previews any more.`,
    [
      `Put environment.previews and the target back in ${file} as they were (\`git log -p -- ${file}\` shows them) and run \`opscrew destroy${flags}\`${elsewhere === undefined ? "" : " on the computer that set it up"}: it removes the gate with every preview.`,
      ...(again === undefined ? [] : [`Then take them out and run \`${again}\` again.`]),
      ...(elsewhere === undefined
        ? []
        : [
            `If the gate is gone already, delete ${elsewhere} instead: only that file speaks for it.`,
          ]),
    ].join(" "),
  );
}

/** The stacks that are always there where a Swarm runs previews, whichever way GitHub asks for them. */
const PREVIEWS_STACK = /^opscrew-([a-z0-9][a-z0-9-]*)-preview-(?:gate|edge)$/;

/** Whether the stack `name` says that its Swarm runs pull requests' previews. */
export function isPreviewsStack(name: string): boolean {
  return PREVIEWS_STACK.test(name) || name.startsWith("opscrew-preview-");
}

/**
 * Refuses the environment of `deps` on a Swarm in the user's Portainer that runs previews, by what
 * Portainer shows of it (`stacks`) and, for prod, by OpsCrew's own record too: Portainer may leave a
 * gate out of what it shows a user who is no administrator.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before any change.
 */
export async function requireNoPreviewsInPortainer(
  deps: Pick<PhaseDeps, "paths" | "reporter">,
  plan: DeployPlan,
  input: { stacks: readonly string[]; place: PortainerPlace; admin: boolean; again: string },
): Promise<void> {
  const { paths } = deps;
  const { stacks, place, admin, again } = input;
  await requireNoStrandedGate(paths, plan, { stacks, again });
  await requireNoPreviewsOnSwarm(paths, plan, stacks, again);
  if (paths.environment !== "prod") return;
  await requireNoPreviewsBesideProd(paths, place, again);
  if (admin) return;
  deps.reporter.warn(
    "Your Portainer token isn't an administrator's, so Portainer may not show OpsCrew every stack of this Docker Swarm. OpsCrew found no pull requests' previews there and knows of none in this repository. If another repository's previews run there, move them or production first: whoever broke into their gate would control production too.",
  );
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
