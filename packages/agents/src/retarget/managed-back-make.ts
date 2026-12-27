/**
 * What a move from AWS, Azure or Google Cloud makes for the new server before the app's data comes
 * (feature 104, plan.md decision 10): the server itself by the step every move has, then what a
 * provision would have made first and a move between servers finds there already: the bucket of the
 * server's design, and at Cloudflare the certificate and the settings of a proxied domain.
 */
import { OpsCrewError } from "@opscrew/core";
import { providerBucket } from "@opscrew/iac-templates";
import { orderedStorageAt } from "../design/storage";
import { workflowBranch } from "../environments/branches";
import {
  keepCertificateRequest,
  originTlsApply,
  originTlsNotes,
  planOriginTls,
} from "../provision/origin-tls";
import { recordedEdge, withCloudflareZone } from "../provision/render";
import {
  applySharedCloudflare,
  planSharedCloudflare,
  readCloudflareRecord,
} from "../provision/shared-cloudflare";
import {
  prepareOrderedStorage,
  requireR2Cloudflare,
  requireStorageKey,
} from "../provision/storage";
import type { StorageLogin } from "../shared";
import { createFirstBucket } from "./bucket";
import type { BackMove } from "./managed-back-side";
import { backSides, holdBeside } from "./managed-back-turn";
import { noteMove, orStop, readMoveRecord } from "./managed-side";
import { type MoveSession, renderFiles } from "./session";
import { deploymentBranchSnapshot, deployStep, pendingStop } from "./steps";
import { RUN_COMMAND } from "./texts";
import type { RetargetOptions, RetargetResult } from "./types";
import { copiesData } from "./window";

/** Keeps the branch's deploy files before the first pull request changes them, for the way back. */
async function noteReplaced(move: BackMove): Promise<void> {
  const { base, cloud } = move;
  if ((await readMoveRecord(move)).replaced !== undefined) return;
  const { deps, github, plan } = base;
  const branch = workflowBranch(plan, github.defaultBranch);
  const { sha, read } = await deploymentBranchSnapshot(deps, branch);
  if (sha === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew couldn't fetch the branch ${branch} from GitHub. The app on ${cloud} still serves.`,
      { hint: `Check that \`git fetch\` works here, then run \`${RUN_COMMAND}\` again.` },
    );
  }
  const replaced: Record<string, string | null> = {};
  for (const { kind, path } of await renderFiles(base)) {
    if (kind === "workflow" || kind === "runtime") replaced[path] = (await read(path)) ?? null;
  }
  await noteMove(move, { replaced });
}

/** The bucket of the server's design, by its own approved plan. */
async function makeBucket(session: MoveSession): Promise<RetargetResult | undefined> {
  const { cloudflare, command, deps, plan, services } = session;
  requireR2Cloudflare(plan, cloudflare);
  const bucket = providerBucket(plan);
  if (bucket === undefined) return undefined;
  let key: StorageLogin | undefined;
  if (orderedStorageAt(bucket.provider) !== undefined) {
    const ordered = await orStop(session, deps, (watched) =>
      prepareOrderedStorage(watched, plan, services, { command, phase: "retarget" }),
    );
    if ("stop" in ordered) return ordered.stop;
    if ("orderPlanHash" in ordered.value) return pendingStop(session, ordered.value.orderPlanHash);
    key = ordered.value.key;
  } else if (bucket.provider !== "r2") {
    // R2's is limited to its bucket, so it comes after it, with the deploy secrets.
    key = await requireStorageKey(deps, plan, services, { command });
  }
  return createFirstBucket(session, key);
}

/** The app's certificate from Cloudflare and its zone's settings, by their own approved plan. */
async function makeCertificate(session: MoveSession): Promise<RetargetResult | undefined> {
  const { cloudflare, command, deps, plan, services } = session;
  if (cloudflare === undefined) return undefined;
  const record = await readCloudflareRecord(deps.paths);
  const tls = await planOriginTls(deps, {
    plan,
    record: record?.zoneId === cloudflare.zoneId ? record : undefined,
    served: undefined,
  });
  const shared = await planSharedCloudflare(deps, {
    services,
    plan,
    cloudflare,
    command,
    tls: { ...(tls === undefined ? {} : { tls: tls.desired }), minTls: true },
    ...(tls === undefined ? {} : { notes: originTlsNotes(tls, undefined) }),
  });
  if (shared === undefined) return undefined;
  if (tls !== undefined && shared.main !== undefined) {
    await keepCertificateRequest(deps, tls, shared.main.plan);
  }
  const applied = await orStop(session, deps, (watched) =>
    applySharedCloudflare(watched, shared, {
      app: plan.app.name,
      planOnly: false,
      command,
      phase: "retarget",
      ...originTlsApply(deps, tls, services),
    }),
  );
  if ("stop" in applied) return applied.stop;
  // The new server's files and its deploy secret carry the certificate made just now.
  session.site = await recordedEdge(deps, withCloudflareZone(plan, cloudflare));
  return undefined;
}

/** Step `deployed`: what the new server needs around it, then its first deploy. */
export async function arriveStep(
  move: BackMove,
  options: Pick<RetargetOptions, "hostKey" | "publicImage">,
): Promise<RetargetResult | undefined> {
  const { base } = move;
  await noteReplaced(move);
  await holdBeside(move);
  // Noted either way: without data to wait for, the first deploy starts the app there.
  await backSides(move).note(copiesData(base.plan) ? {} : { to: "may-run" });
  return (
    (await makeBucket(base)) ?? (await makeCertificate(base)) ?? (await deployStep(base, options))
  );
}
