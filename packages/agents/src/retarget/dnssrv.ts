/**
 * A move's DNS with the domain in OpsCrew Managed DNS (`dns.provider: "dnssrv"`, #187): each step a
 * records plan of its own approved by its hash. Before the switch the records still point at the
 * old side with their TTL lowered to 60 seconds; the switch points them at the new side, still at 60;
 * `--finish` puts the standard 300 back once the new side answers; `--abort` points them back at
 * the old side at 300.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { createDnssrvClient, DNSSRV_CUTOVER_TTL, DNSSRV_STANDARD_TTL } from "../dnssrv/client";
import { type DnssrvRecordsOutcome, syncDnssrvRecords } from "../dnssrv/records";
import type { ServerAddress } from "../shared";
import type { MoveSession } from "./session";

/** True when the move switches the app's records in OpsCrew Managed DNS. */
export function dnssrvMove(plan: Pick<DeployPlan, "dns">): boolean {
  return plan.dns.provider === "dnssrv" && plan.dns.domain !== undefined;
}

/** The step's records plan: the domain's records at `address`, with `ttl`, asked as `purpose`. */
async function moveRecords(
  session: MoveSession,
  address: ServerAddress,
  ttl: number,
  purpose: string,
  unchanged: string,
): Promise<DnssrvRecordsOutcome> {
  const { deps, plan } = session;
  return syncDnssrvRecords(deps, {
    client: session.services.dnssrv ?? createDnssrvClient(deps),
    plan,
    address,
    planOnly: false,
    command: session.command,
    phase: "retarget",
    ttl,
    purpose,
    unchanged,
  });
}

/** Before the switch: the records at the old side, their TTL lowered for a quick cutover. */
export function lowerDnssrvTtl(
  session: MoveSession,
  old: ServerAddress,
  oldWords: string,
): Promise<DnssrvRecordsOutcome> {
  const domain = session.plan.dns.domain;
  return moveRecords(
    session,
    old,
    DNSSRV_CUTOVER_TTL,
    `Lower the TTL of ${domain}'s records to ${DNSSRV_CUTOVER_TTL} seconds before the switch, still pointing at ${oldWords}`,
    `The records of ${domain} still point at ${oldWords}, unchanged.`,
  );
}

/** The switch: the records at the new side, still at the cutover TTL. */
export function switchDnssrvRecords(
  session: MoveSession,
  next: ServerAddress,
  freshWords: string,
): Promise<DnssrvRecordsOutcome> {
  const domain = session.plan.dns.domain;
  return moveRecords(
    session,
    next,
    DNSSRV_CUTOVER_TTL,
    `Switch the records of ${domain} to ${freshWords}`,
    `The records of ${domain} still point at the old side.`,
  );
}

/** `--finish`: the records at the new side with the standard TTL again. */
export function restoreDnssrvTtl(
  session: MoveSession,
  next: ServerAddress,
): Promise<DnssrvRecordsOutcome> {
  const domain = session.plan.dns.domain;
  return moveRecords(
    session,
    next,
    DNSSRV_STANDARD_TTL,
    `Put the TTL of ${domain}'s records back to ${DNSSRV_STANDARD_TTL} seconds`,
    `The records of ${domain} keep their ${DNSSRV_CUTOVER_TTL}-second TTL for now.`,
  );
}

/** `--abort`: the records back at the old side with the standard TTL. */
export function pointDnssrvBack(
  session: MoveSession,
  old: ServerAddress,
  oldWords: string,
): Promise<DnssrvRecordsOutcome> {
  const domain = session.plan.dns.domain;
  return moveRecords(
    session,
    old,
    DNSSRV_STANDARD_TTL,
    `Point the records of ${domain} back at ${oldWords}`,
    `The records of ${domain} are as they were.`,
  );
}
