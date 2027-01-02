/**
 * What restore drills on a schedule mean for a plan of the app's namespace (feature 125, D9): what its
 * approval says of them, the key that may not go there beside them, and the network policies of others
 * that let them out.
 */
import {
  type K8sClient,
  type PlanK8sResult,
  policiesLettingOut,
} from "@opscrew/connector-kubernetes";
import { ageKeyKind, ageRecipientOf, listText, OpsCrewError } from "@opscrew/core";
import {
  CUT_OFF_ADDRESSES,
  DRILL_LIMIT_SECONDS,
  drillScheduleHours,
  k8sDrillSchedule,
  k8sDrillSlotText,
  kubernetesTarget,
  offsitePlace,
  PORTAINER_OFFSITE_VARIABLES,
  renderDrillSchedule,
  scheduleHours,
  selectorLabels,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  kubernetesDatabases,
  snapshotOffsiteOf,
  snapshotScheduleOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { knownRecipients } from "../secrets/store";

/** An age identity anywhere in a text, in the one form it has. */
const IDENTITY = /AGE-SECRET-KEY-(?:PQ-)?1[0-9A-Z]+/g;

/**
 * Refuses a plan that would put a key which opens the copies into the cluster beside scheduled drills
 * (constitution I). `values`: what its Secrets, or its manifests, would hold, by their name.
 */
export async function assertNoCopiesKey(
  { paths }: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  values: Readonly<Record<string, Readonly<Record<string, string>>>>,
): Promise<void> {
  if (k8sDrillSchedule(plan) === undefined) return;
  const recipients = Object.values(values).flatMap(
    (held) => held[PORTAINER_OFFSITE_VARIABLES.recipient] ?? [],
  );
  // Without the list of the keys there were, any age key may be one of them.
  const known = await knownRecipients(paths).catch(() => undefined);
  const opens = (identity: string): boolean => {
    if (ageKeyKind(identity) === undefined) return false;
    if (known === undefined) return true;
    try {
      return [...known, ...recipients].includes(ageRecipientOf(identity));
    } catch {
      return true;
    }
  };
  const names = Object.entries(values)
    .filter(([, held]) =>
      Object.values(held).some((value) => (value.match(IDENTITY) ?? []).some(opens)),
    )
    .map(([name]) => name);
  if (names.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${listText(names)} would hold an age key that opens the app's snapshots, and with restore drills on a schedule no such key may be in the cluster. Nothing was changed.`,
    {
      hint: "Take the key out of the app's values: only you keep it. Or turn the scheduled drills off with `opscrew snapshot drill schedule off`.",
    },
  );
}

type Named = { readonly kind: string; readonly metadata: { readonly name: string } };

/** The network policies in the cluster, none of `ours`, that let the pods out which open the data. */
async function lettingOut(client: K8sClient, plan: DeployPlan, ours: readonly Named[] = []) {
  const { namespace } = kubernetesTarget(plan);
  const names = await policiesLettingOut(client, namespace, selectorLabels(plan, "drill-load"));
  const others = names.filter(
    (name) =>
      !ours.some(({ kind, metadata }) => kind === "NetworkPolicy" && metadata.name === name),
  );
  if (others.length === 0) return undefined;
  const one = others.length === 1;
  return {
    policies: `network ${one ? "policy" : "policies"} ${listText(others)} in namespace "${namespace}"`,
    one,
    remedy: `Make ${one ? "its podSelector" : "their podSelectors"} leave out the pods with the label app.kubernetes.io/component=drill-load`,
  };
}

/**
 * Refuses a plan with scheduled drills while another network policy than those of `manifests` lets the
 * pods out which open the data: the drill's own proof asks only a few addresses.
 */
export async function requireNoDrillWayOut(
  client: K8sClient,
  plan: DeployPlan,
  manifests: readonly Named[],
): Promise<void> {
  if (k8sDrillSchedule(plan) === undefined) return;
  const found = await lettingOut(client, plan, manifests);
  if (found === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The ${found.policies} would let the scheduled drills' pods reach something, and they must reach nothing when they open the app's data. Nothing was changed.`,
    {
      hint: `${found.remedy}, or turn the scheduled drills off with \`opscrew snapshot drill schedule off\`, then run the command again.`,
    },
  );
}

/** What warns of such a policy that came after the schedule. */
export async function drillWaysOut(client: K8sClient, plan: DeployPlan): Promise<string[]> {
  const found = await lettingOut(client, plan);
  if (found === undefined) return [];
  return [
    `The ${found.policies} ${found.one ? "lets" : "let"} the scheduled restore drills' pods reach something, and a drill doesn't see that by itself. ${found.remedy}.`,
  ];
}

/** What the schedule's own snapshots add to the regular ones at the place of the copies. */
function moreCopies(plan: DeployPlan, every: "weekly" | "daily"): string {
  const days = snapshotOffsiteOf(plan)?.days ?? 0;
  const schedule = snapshotScheduleOf(plan);
  const kept = (hours: number) => Math.ceil((days * 24) / hours);
  const regular =
    schedule === undefined
      ? ""
      : `, beside the ${kept(scheduleHours(schedule.every))} of the snapshot schedule`;
  return `Each drill's own snapshot stays ${days} days as the others do, so there are up to ${kept(drillScheduleHours(every))} more copies${regular}. They go by their age alone, so these push no other one out.`;
}

/** What a plan that deletes scratch volumes of drills says of it. */
export const scratchNotes = ({
  deleteScratch = [],
}: Pick<PlanK8sResult["plan"], "deleteScratch">): string[] =>
  deleteScratch.map(
    ({ name }) =>
      `Deletes the volume ${name} of the scheduled restore drills. None of the app's data is only there.`,
  );

/** What the approval of a plan says of its scheduled drills, and of the scratch volumes it deletes. */
export function drillScheduleNotes(
  plan: DeployPlan,
  planned: Pick<PlanK8sResult["plan"], "deleteScratch">,
): string[] {
  const gone = scratchNotes(planned);
  const every = k8sDrillSchedule(plan);
  const claim = renderDrillSchedule(plan).find(({ kind }) => kind === "PersistentVolumeClaim");
  if (every === undefined || claim === undefined) return gone;
  const offsite = snapshotOffsiteOf(plan);
  const place = offsite === undefined ? "" : ` in ${offsitePlace(plan, offsite)}`;
  const spec = claim.spec as { resources: { requests: { storage: string } } };
  const names = kubernetesDatabases(plan).map(({ name, memoryMb }) => `${name} ${memoryMb} MB`);
  const minutes = DRILL_LIMIT_SECONDS / 60;
  return [
    ...gone,
    `Restore drills run ${k8sDrillSlotText(every)}, for ${minutes} minutes at most. Each takes a snapshot of its own, puts it${place}, and loads the dumps it just made into throwaway databases that can reach nothing (${listText(names)}, one after the other). Then it deletes the dumps and those databases, also when it fails.`,
    DRILL_PROVES,
    moreCopies(plan, every),
    `They keep the volume ${claim.metadata.name} of ${spec.resources.requests.storage}, which may cost money and is empty between drills. If its storage class keeps deleted volumes (reclaim policy Retain), its disk stays when the schedule goes: delete that yourself.`,
    "While a drill runs, no snapshot, restore, password change or other drill starts. One that finds another of them running waits for ten minutes, then is skipped.",
    "Their pods hold no login of the cluster. The one that loads the data must prove that it reaches nothing before it opens the dumps, and a cluster that doesn't enforce network policies ends each drill there. A pod beside it has the network for that proof, and sees no data.",
    `For that proof it asks ${listText(Object.values(CUT_OFF_ADDRESSES))}, and nothing else. Without a login it can't see a network policy that someone adds later for another address: \`opscrew status\` warns of one, and provision refuses while there is one.`,
    "When a drill's node goes away in the middle, its data stays on that volume until the next drill deletes it.",
  ];
}

/** What a scheduled drill in a cluster says of the snapshots, and what it can't. */
export const DRILL_PROVES =
  "A drill proves that a dump of each database loads and has its tables. It doesn't open the encrypted copy it uploaded, because the key for that may not be in the cluster: `opscrew restore --drill` with your key does.";
