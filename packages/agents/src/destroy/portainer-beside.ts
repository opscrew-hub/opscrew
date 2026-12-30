/**
 * The stacks of OpsCrew's own beside an app's on a Docker Swarm in the user's Portainer: the
 * scheduled snapshots', the autoscaler's and the add-ons' that no other app uses (113). `destroy`
 * removes each only with an approval of its own, by the hash of its removal, asked before anything
 * changes; without one, or when Portainer doesn't say whose the stack is, it stays and the user is
 * told.
 */
import {
  applySwarmAddonStack,
  applySwarmScalerStack,
  applySwarmScheduleStack,
  PORTAINER_SWARM_ADDON_NAMES,
  type PortainerClient,
  planSwarmScalerStack,
  planSwarmScheduleStack,
  type StackPlan,
  stackPlanHash,
  swarmAddonStackName,
  swarmScalerStackName,
  swarmScheduleStackName,
} from "@opscrew/connector-portainer";
import type { ApprovalRecord, ApprovalRequest } from "@opscrew/contracts";
import { errorText, listText } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import {
  isItsSwarmAddon,
  swarmAddonOfOthersText,
  swarmSecretsLeftText,
} from "../addons/swarm-share";
import type { PhaseDeps } from "../context";
import {
  leavesForeignStack,
  portainerSwarmAddonRecord,
  staticStackCompose,
  swarmAddonApps,
  swarmAddonDetails,
  swarmAddonFacts,
  swarmAddonRemoval,
} from "../provision/portainer-flow";
import { refusalReason } from "../shared";

/** The planned removal of one of the stacks. */
interface StackRemoval {
  name: string;
  /** What the stack is, in words. */
  what: string;
  /** The change's title, for the list of what the teardown removes. */
  title: string;
  hash: string;
  request: ApprovalRequest;
  /** Whether a script can approve it too, with the hash and the name. */
  scripted: boolean;
  apply: () => Promise<unknown>;
}

export interface StacksBeside {
  removals: readonly StackRemoval[];
  /** What stays although the app goes, for the list of what remains. */
  left: string[];
}

/** One of the stacks that stays: said where the user reads what is left. */
const stays = (name: string, what: string, why: string) =>
  `The stack ${name} in your Portainer (${what}): ${why}. Remove it there (Stacks) once you don't need it.`;

/** Where on the Swarm the stacks are. */
interface SwarmPlace {
  stacks: Awaited<ReturnType<PortainerClient["listStacks"]>>;
  environmentId: number;
  swarmId: string;
}

/**
 * Plans the removal of the add-ons' stacks that were this app's alone (T11313, FR-11318): those a
 * service of the app uses, or its project owns, while no other app's service uses them. One that
 * nobody uses and another project set up stays, and is named. When Portainer doesn't answer, nobody
 * knows who uses them, and they all stay.
 */
export async function planAddonStacks(
  deps: PhaseDeps,
  client: PortainerClient,
  plan: DeployPlan,
  { stacks, environmentId, swarmId }: SwarmPlace,
): Promise<StacksBeside> {
  const there = PORTAINER_SWARM_ADDON_NAMES.filter((addon) =>
    stacks.some((stack) => stack.name.toLowerCase() === swarmAddonStackName(addon)),
  );
  const removals: StackRemoval[] = [];
  const left: string[] = [];
  if (there.length === 0) return { removals, left };
  try {
    const facts = await swarmAddonFacts(client, plan, environmentId);
    for (const addon of there) {
      const name = swarmAddonStackName(addon);
      const record = await portainerSwarmAddonRecord(client, facts, addon);
      if (record === undefined) continue;
      const apps = swarmAddonApps(plan, facts, addon);
      const others = facts.otherUsers.get(addon) ?? [];
      if (!isItsSwarmAddon(record, apps)) {
        if (others.length > 0) continue;
        left.push(swarmAddonOfOthersText(name, record, "remove it in your Portainer (Stacks)"));
        continue;
      }
      if (others.length > 0) {
        deps.reporter.info(
          `Keeping Swarm add-on stack "${name}" in Portainer because ${others.join(", ")} still uses it.`,
        );
        continue;
      }
      const removal = await swarmAddonRemoval(client, {
        plan,
        addon,
        environmentId,
        swarmId,
        facts,
      });
      const titles = removal.changes.flatMap((change) =>
        change.state === "change" ? [change.title] : [],
      );
      if (titles.length === 0) continue;
      const hash = stackPlanHash(removal);
      removals.push({
        name,
        what: `the add-on ${addon}`,
        title: titles.join("; "),
        hash,
        request: {
          kind: "stack-apply",
          planHash: hash,
          title: `Remove unused Swarm add-on stack "${name}" from Portainer`,
          details: swarmAddonDetails(removal),
          allowDestroy: true,
          confirmPhrase: name,
        },
        scripted: false,
        apply: async () => {
          const { leftSecrets = [] } = await applySwarmAddonStack(client, removal, {
            approvedHash: hash,
            allowDestroy: true,
          });
          if (leftSecrets.length > 0) deps.reporter.warn(swarmSecretsLeftText(name, leftSecrets));
        },
      });
    }
  } catch (error) {
    const names = listText(there.map(swarmAddonStackName));
    deps.reporter.warn(
      `OpsCrew could not read which apps use the add-ons on your Swarm, so it leaves their stacks (${names}): ${errorText(error)}`,
    );
    return {
      removals: [],
      left: [
        `The add-ons' stacks in your Portainer (${names}): OpsCrew could not read which apps use them. Remove one that no app uses there (Stacks).`,
      ],
    };
  }
  return { removals, left };
}

/**
 * Plans the removal of the stacks beside the app's that are in `stacks`, before anything changes. A
 * stack of the user's own with such a name stays, and so does one whose file Portainer doesn't give.
 */
export async function planStacksBeside(
  deps: PhaseDeps,
  client: PortainerClient,
  plan: DeployPlan,
  at: SwarmPlace,
): Promise<StacksBeside> {
  const { stacks, environmentId, swarmId } = at;
  const app = plan.app.name;
  const environment = plan.environment?.name ?? "prod";
  const where = { app, environmentId, swarmId, action: "remove" } as const;
  const scalerPhrase = `${app}-${environment}`;
  const kinds = [
    {
      name: swarmScheduleStackName(app),
      what: "the scheduled snapshots",
      confirmPhrase: app,
      plan: (found: { existingCompose?: string }) =>
        planSwarmScheduleStack({ stacks, ...found }, where),
      apply: (removal: StackPlan, approvedHash: string) =>
        applySwarmScheduleStack(client, removal, { approvedHash, allowDestroy: true }),
    },
    {
      name: swarmScalerStackName(app),
      what: "the autoscaler",
      confirmPhrase: scalerPhrase,
      plan: (found: { existingCompose?: string }) =>
        planSwarmScalerStack({ stacks, ...found }, { ...where, environment }),
      apply: (removal: StackPlan, approvedHash: string) =>
        applySwarmScalerStack(client, removal, {
          approvedHash,
          confirmPhrase: scalerPhrase,
          allowDestroy: true,
        }),
    },
  ];
  const removals: StackRemoval[] = [];
  const left: string[] = [];
  for (const { name, what, confirmPhrase, ...kind } of kinds) {
    if (!stacks.some((stack) => stack.name.toLowerCase() === name)) continue;
    let removal: StackPlan;
    try {
      removal = kind.plan(await staticStackCompose(client, stacks, name));
    } catch (error) {
      deps.reporter.warn(
        `Portainer did not give the file of the stack "${name}" (${what}), so OpsCrew can't tell whether it is this app's and leaves it: ${errorText(error)}`,
      );
      left.push(stays(name, what, "OpsCrew could not read whether it is this app's"));
      continue;
    }
    if (leavesForeignStack(deps, removal, name)) continue;
    const titles = removal.changes.flatMap((change) =>
      change.state === "change" ? [change.title] : [],
    );
    if (titles.length === 0) continue;
    const hash = stackPlanHash(removal);
    removals.push({
      name,
      what,
      title: titles.join("; "),
      hash,
      request: {
        kind: "stack-apply",
        planHash: hash,
        title: `Remove the stack "${name}" (${what}) from your Portainer`,
        details: titles.join("\n"),
        allowDestroy: true,
        confirmPhrase,
      },
      scripted: true,
      apply: () => kind.apply(removal, hash),
    });
  }
  const addons = await planAddonStacks(deps, client, plan, at);
  return { removals: [...removals, ...addons.removals], left: [...left, ...addons.left] };
}

/** Said of a stack that stays: no later run asks for it, since the app is no longer deployed. */
const NOT_ASKED_AGAIN =
  "Once the app is removed, `opscrew destroy` doesn't ask for it again: remove it in your Portainer then (Stacks)";

/**
 * `--plan-only`: shows each removal with the hash and the name that approve it, and what stays
 * anyway.
 */
export async function showStacksBeside(
  deps: PhaseDeps,
  { removals, left }: StacksBeside,
  name: string,
): Promise<void> {
  for (const { request, hash, name: stack, scripted } of removals) {
    await deps.approvals.request(request);
    if (request.confirmPhrase === name) continue;
    deps.reporter.info(
      `${scripted ? `A script removes the stack ${stack} only with \`--approve ${hash} --confirm ${request.confirmPhrase}\` beside \`--confirm ${name}\`; without them it stays.` : `Only a run in a terminal removes the stack ${stack}, once you type its name; in a script it stays.`} ${NOT_ASKED_AGAIN}.`,
    );
  }
  for (const item of left) deps.reporter.info(`Stays: ${item}`);
}

/** The removals the user approves, each by its own hash. The others stay, and `beside.left` says so. */
export async function approveStacksBeside(
  deps: PhaseDeps,
  beside: StacksBeside,
): Promise<{ removal: StackRemoval; approval: ApprovalRecord }[]> {
  const approved: { removal: StackRemoval; approval: ApprovalRecord }[] = [];
  for (const removal of beside.removals) {
    const approval = await deps.approvals.request(removal.request);
    if (approval.approved) {
      approved.push({ removal, approval });
      continue;
    }
    deps.reporter.warn(
      `The removal of the stack "${removal.name}" (${removal.what}) was not approved${refusalReason(approval)}, so it stays in your Portainer. ${NOT_ASKED_AGAIN}.`,
    );
    beside.left.push(stays(removal.name, removal.what, "its removal was not approved"));
  }
  return approved;
}

/** Removes the stack of an approved removal; its approval is checked again first. */
export async function removeStackBeside(deps: PhaseDeps, removal: StackRemoval): Promise<void> {
  const { name, hash } = removal;
  await deps.approvals.assertApprovedStackPlan(hash, { allowDestroy: true });
  await removal.apply();
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: `remove static Swarm stack ${name} (${hash.slice(0, 12)})`,
    target: "portainer",
    decision: "allow",
  });
}
