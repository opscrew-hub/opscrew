/**
 * A move's DNS with the domain in OpsCrew Managed DNS (`dns.provider: "dnssrv"`, #187): each step a
 * records plan of its own approved by its hash. Before the switch the records still point at the
 * old side with their TTL lowered to 60 seconds (and the move waits until resolvers dropped the
 * old 300); the switch points them at the new side, still at 60; `--finish` puts the standard 300
 * back once the new side answers; `--abort` points them back at the old side at 300.
 *
 * A run without a terminal shows each plan and its hash and stops ({@link pendingStop}) unless
 * `--approve` names it, as for the move's other hash-bound plans.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { createDnssrvClient, DNSSRV_CUTOVER_TTL, DNSSRV_STANDARD_TTL } from "../dnssrv/client";
import {
  type DnssrvRecordsOutcome,
  type OwnTargets,
  syncDnssrvRecords,
  targetsOf,
} from "../dnssrv/records";
import type { ServerAddress } from "../shared";
import type { MoveSession } from "./session";
import { appliesNow, pendingStop } from "./steps";
import type { RetargetResult } from "./types";

/**
 * True when the move switches the app's records in OpsCrew Managed DNS. With an edge in front they
 * lead to the edge, and stay there.
 */
export function dnssrvMove(plan: Pick<DeployPlan, "dns">): boolean {
  const { provider, domain, edge } = plan.dns;
  return provider === "dnssrv" && domain !== undefined && edge === undefined;
}

/** How long resolvers may keep the records' standard TTL: the wait after lowering it. */
export const TTL_DRAIN_MS = DNSSRV_STANDARD_TTL * 1000;

/** A step's outcome: its records written (or already in place), or a stop with its plan's hash. */
export type DnssrvStep = { outcome: DnssrvRecordsOutcome } | { stop: RetargetResult };

/** The step's input: the domain's records at `address` with `ttl`, asked as `purpose`. */
interface StepInput {
  address: ServerAddress;
  ttl: number;
  purpose: string;
  unchanged: string;
  /** Flags the command needs again with `--approve` (`--allow-downtime`, `--confirm <app>`). */
  flags?: readonly string[];
  /** Runs once the records plan is approved, right before its first write (never otherwise). */
  beforeWrite?: () => Promise<void>;
}

/**
 * What a `www.` record points at when it is this app's, for each records plan of a move and the
 * switch's preview, so they all have one hash: the old side. The move writes `www.` at the new side
 * only with `dns.www`; without it, another app may serve that name from there already.
 */
const movedTargets = ({ servers }: MoveSession): OwnTargets => ({
  only: targetsOf(servers.from, undefined),
});

/**
 * The step's records plan: shown with its hash in a run without a terminal, which stops unless
 * `--approve` names that hash; otherwise asked for and written.
 */
async function step(session: MoveSession, input: StepInput): Promise<DnssrvStep> {
  const { deps, plan } = session;
  const sync = (planOnly: boolean) =>
    syncDnssrvRecords(deps, {
      client: session.services.dnssrv ?? createDnssrvClient(deps),
      plan,
      address: input.address,
      planOnly,
      command: session.command,
      phase: "retarget",
      ttl: input.ttl,
      purpose: input.purpose,
      unchanged: input.unchanged,
      ours: movedTargets(session),
      ...(planOnly || input.beforeWrite === undefined ? {} : { beforeWrite: input.beforeWrite }),
    });
  if (!deps.interactive) {
    const shown = await sync(true);
    if (shown.pendingHash === undefined) return { outcome: shown };
    if (!appliesNow(session, shown.pendingHash)) {
      return { stop: pendingStop(session, shown.pendingHash, input.flags ?? []) };
    }
  }
  return { outcome: await sync(false) };
}

/** The switch's plan, shown before the window so a script never stops the app for nothing. */
export async function previewDnssrvSwitch(
  session: MoveSession,
  next: ServerAddress,
  flags: readonly string[],
): Promise<RetargetResult | undefined> {
  const { deps, plan } = session;
  if (deps.interactive) return undefined;
  const shown = await syncDnssrvRecords(deps, {
    client: session.services.dnssrv ?? createDnssrvClient(deps),
    plan,
    address: next,
    planOnly: true,
    command: session.command,
    phase: "retarget",
    ttl: DNSSRV_CUTOVER_TTL,
    ours: movedTargets(session),
  });
  if (shown.pendingHash === undefined || session.approve === shown.pendingHash) return undefined;
  return pendingStop(session, shown.pendingHash, flags);
}

/** Before the switch: the records at the old side, their TTL lowered for a quick cutover. */
export function lowerDnssrvTtl(
  session: MoveSession,
  old: ServerAddress,
  oldWords: string,
  flags: readonly string[],
): Promise<DnssrvStep> {
  const domain = session.plan.dns.domain;
  return step(session, {
    address: old,
    ttl: DNSSRV_CUTOVER_TTL,
    purpose: `Lower the TTL of ${domain}'s records to ${DNSSRV_CUTOVER_TTL} seconds before the switch, still pointing at ${oldWords}`,
    unchanged: `The records of ${domain} still point at ${oldWords}, unchanged.`,
    flags,
  });
}

/** The switch: the records at the new side, still at the cutover TTL. */
export function switchDnssrvRecords(
  session: MoveSession,
  next: ServerAddress,
  freshWords: string,
  flags: readonly string[],
  beforeWrite: () => Promise<void>,
): Promise<DnssrvStep> {
  const domain = session.plan.dns.domain;
  return step(session, {
    address: next,
    ttl: DNSSRV_CUTOVER_TTL,
    purpose: `Switch the records of ${domain} to ${freshWords}`,
    unchanged: `The records of ${domain} still point at the old side.`,
    flags,
    beforeWrite,
  });
}

/** `--finish`: the records at the new side with the standard TTL again. */
export function restoreDnssrvTtl(session: MoveSession, next: ServerAddress): Promise<DnssrvStep> {
  const domain = session.plan.dns.domain;
  return step(session, {
    address: next,
    ttl: DNSSRV_STANDARD_TTL,
    purpose: `Put the TTL of ${domain}'s records back to ${DNSSRV_STANDARD_TTL} seconds`,
    unchanged: `The records of ${domain} keep their ${DNSSRV_CUTOVER_TTL}-second TTL for now.`,
  });
}

/** `--abort`: the records back at the old side with the standard TTL. */
export function pointDnssrvBack(
  session: MoveSession,
  old: ServerAddress,
  oldWords: string,
  flags: readonly string[],
  beforeWrite: () => Promise<void>,
): Promise<DnssrvStep> {
  const domain = session.plan.dns.domain;
  return step(session, {
    address: old,
    ttl: DNSSRV_STANDARD_TTL,
    purpose: `Point the records of ${domain} back at ${oldWords}`,
    unchanged: `The records of ${domain} are as they were.`,
    flags,
    beforeWrite,
  });
}
