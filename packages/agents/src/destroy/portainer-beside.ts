/**
 * The stacks of OpsCrew's own beside an app's on a Docker Swarm in the user's Portainer: the
 * scheduled snapshots' and the autoscaler's (113). `destroy` removes each only with an approval of
 * its own, by the hash of its removal; without one, or when Portainer doesn't say whose the stack
 * is, it stays and the user is told.
 */
import {
  applySwarmScalerStack,
  applySwarmScheduleStack,
  type PortainerClient,
  planSwarmScalerStack,
  planSwarmScheduleStack,
  type StackPlan,
  stackPlanHash,
  swarmScalerStackName,
  swarmScheduleStackName,
} from "@opscrew/connector-portainer";
import type { ApprovalRecord, ApprovalRequest } from "@opscrew/contracts";
import { errorText } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { leavesForeignStack, staticStackCompose } from "../provision/portainer-flow";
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

/**
 * Plans the removal of the stacks beside the app's that are in `stacks`, before anything changes. A
 * stack of the user's own with such a name stays, and so does one whose file Portainer doesn't give.
 */
export async function planStacksBeside(
  deps: PhaseDeps,
  client: PortainerClient,
  plan: DeployPlan,
  at: {
    stacks: Awaited<ReturnType<PortainerClient["listStacks"]>>;
    environmentId: number;
    swarmId: string;
  },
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
      apply: () => kind.apply(removal, hash),
    });
  }
  return { removals, left };
}

/** `--plan-only`: shows each removal with the hash and the name that approve it. */
export async function showStacksBeside(
  deps: PhaseDeps,
  { removals }: StacksBeside,
  name: string,
): Promise<void> {
  for (const { request, hash, name: stack } of removals) {
    await deps.approvals.request(request);
    if (request.confirmPhrase === name) continue;
    deps.reporter.info(
      `A script removes the stack ${stack} only with \`--approve ${hash} --confirm ${request.confirmPhrase}\` beside \`--confirm ${name}\`; without them it stays.`,
    );
  }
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
      `The removal of the stack "${removal.name}" (${removal.what}) was not approved${refusalReason(approval)}, so it stays in your Portainer.`,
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
