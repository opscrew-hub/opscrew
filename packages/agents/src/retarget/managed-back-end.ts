/**
 * The end of a move from AWS, Azure or Google Cloud to a server (feature 104, plan.md decision 10):
 * `--finish` deletes the app's infrastructure at the cloud and gives the server the app's usual
 * files, and `--abort` brings the app at the cloud back, until then also after the switch. Both go on
 * where a run of theirs stopped.
 */
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type { ApprovalRequest, ManagedCloudProviderId } from "@opscrew/contracts";
import {
  canonicalJson,
  exists,
  normalizeHostName,
  OpsCrewError,
  readTextIfExists,
  sha256Hex,
  tfstateFile,
  writeFileAtomic,
} from "@opscrew/core";
import {
  CAA_ISSUERS,
  caaIssuers,
  edgeProxy,
  providerBucket,
  runtimeDir,
  storageRootDir,
} from "@opscrew/iac-templates";
import { type DeployPlan, readArtifact, requireWebProcess } from "@opscrew/plan-schema";
import { resumeCheck } from "../check/provision";
import type { PhaseDeps } from "../context";
import { runDestroy } from "../destroy/run";
import { withCloudflareZone } from "../provision/render";
import {
  abortedCost,
  chooseEngine,
  endBilling,
  recordServerAddress,
  writePlan,
  writeRenderedFiles,
} from "../shared";
import { reasonOf } from "../shared/errors";
import { stateHoldsNothing } from "../shared/infra-state";
import { ADDRESS_TYPES, appRecord, comparable, type ManagedDnsZone } from "../shared/managed-dns";
import { placedEngine } from "../shared/managed-place";
import { runPhase } from "../shared/phase-status";
import { pollUntil } from "../shared/wait";
import { writeStorageFiles } from "./bucket";
import { filesGone, filesLeft } from "./managed-back-copy";
import { atCloud, type BackMove, type BackSide, openBack, recordedBack } from "./managed-back-side";
import { startOld, stopOld } from "./managed-back-stop";
import {
  clearInterrupted,
  lostByAbort,
  newWords,
  requireServed,
  sentAlready,
  serverZone,
  startAgain,
  visitorRecords,
} from "./managed-back-window";
import {
  awaitOldRecord,
  destroyServices,
  filesInGit,
  keepMovingFiles,
  publishFiles,
  refuseLost,
  removes,
  requireFinishable,
} from "./managed-end";
import { askApp } from "./managed-probe";
import {
  cloudPhases,
  forgetMovingFiles,
  noteMove,
  type OrStop,
  orStop,
  readMoveRecord,
  type SavedDnsRecord,
} from "./managed-side";
import { leadsToCloud } from "./managed-where";
import { endMoveServers } from "./servers";
import {
  auditMove,
  auditStep,
  moveOf,
  planFilePath,
  renderFiles,
  saveMove,
  useLayout,
  waitsOf,
  warnUnusedApproval,
} from "./session";
import { moveSide } from "./sides";
import { appliesNow, pendingStop } from "./steps";
import { systemResolve } from "./switch";
import { ABORT_COMMAND, FINISH_COMMAND } from "./texts";
import type { AbortRetargetOptions, FinishRetargetOptions, RetargetResult } from "./types";
import {
  asOpsCrewError,
  audited,
  holdNewApp,
  stepBefore,
  waitHealthy,
  withoutAddresses,
} from "./window";

/** The phases of the cloud that the app leaves. */
const phasesAt = ({ old }: Pick<BackSide, "old">) =>
  cloudPhases(old.target.provider as ManagedCloudProviderId);

/** Stops while the app's bucket at the cloud holds files that would go with it, or keep it there. */
async function requireFilesTaken(move: BackMove): Promise<void> {
  const { base, cloud } = move;
  base.deps.reporter.step(`Looking at the app's files on ${cloud}`);
  const { any, uncopied } = await filesLeft(move);
  if (uncopied > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${uncopied === 1 ? "1 file" : `${uncopied} files`} in the app's bucket on ${cloud} changed after the move copied it, so ${uncopied === 1 ? "it is" : "they are"} only there. Nothing was deleted.`,
      {
        hint: `Copy what the app needs to its new bucket yourself, then empty the one on ${cloud} in its console, old versions included. Then run \`${FINISH_COMMAND}\` again.`,
      },
    );
  }
  if (any) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app's bucket on ${cloud} still has files, or old versions of them, and ${cloud} deletes a bucket only once it is empty. Nothing was deleted.`,
      {
        hint: `Check that your app shows its files, then empty that bucket in ${cloud}'s console, old versions included, and run \`${FINISH_COMMAND}\` again. From then on \`${ABORT_COMMAND}\` brings the app back without its files.`,
      },
    );
  }
}

/**
 * Takes the domain's records that the switch wrote into the server's infrastructure state, which had
 * none until now: without this the next provision would make them a second time.
 */
async function adoptRecords(move: BackMove): Promise<void> {
  const { base } = move;
  const { cloudflare, deps, dir, engine, env, plan } = base;
  const zone = await serverZone(move);
  if (zone === undefined) return;
  const { domain = "", proxied } = plan.dns;
  await useLayout(base, "switched");
  const issuers = proxied ? [] : caaIssuers(withCloudflareZone(plan, cloudflare));
  const names = { A: "a[0]", AAAA: "aaaa[0]", CNAME: "www[0]" } as const;
  const wanted = [
    ...visitorRecords(move).map(({ content, name, type }) => ({
      type,
      name,
      resource: names[type as keyof typeof names],
      is: (found: string) => comparable(type, found) === comparable(type, content),
    })),
    ...issuers.map((issuer) => ({
      type: "CAA" as const,
      name: domain,
      resource: `caa["${issuer}"]`,
      is: (found: string) => found.toLowerCase().includes(`"${issuer}"`),
    })),
  ];
  const known = await engine.stateResources(tfstateFile(deps.paths), { env });
  for (const { is, name, resource, type } of wanted) {
    const address = `module.dns.cloudflare_dns_record.${resource}`;
    if (known.includes(address)) continue;
    const listed = await zone.client.listDnsRecords(zone.zoneId, { name, type });
    const record = listed.find((one) => one.comment === OPSCREW_MANAGED_COMMENT && is(one.content));
    if (record === undefined) continue;
    await engine.importResource(dir, address, `${zone.zoneId}/${record.id}`, { env });
  }
}

/** Deletes the app's infrastructure at the cloud, by the cloud's own destroy plan. */
async function destroyOld(
  move: BackMove,
  options: Pick<FinishRetargetOptions, "engine">,
  began: boolean,
): Promise<OrStop<readonly string[]>> {
  const { base, cloud, deps, old } = move;
  const engine = placedEngine(
    deps,
    old,
    await chooseEngine(deps, options.engine ?? old.infra.engine, base.services.engine),
  );
  deps.reporter.step(`Deleting the app's infrastructure on ${cloud}`);
  // `--abort` stays possible until the removal itself is approved.
  const approvals: PhaseDeps["approvals"] = Object.assign(Object.create(deps.approvals), {
    request: async (request: ApprovalRequest) => {
      // Last, so that nobody empties the bucket for a removal that is refused for another reason.
      if (!began && removes(request)) await requireFilesTaken(move);
      const record = await deps.approvals.request(request);
      if (record.approved && removes(request)) await noteMove(move, { finishing: true });
      return record;
    },
  });
  const gone = await orStop(base, { ...deps, approvals }, (watched) =>
    phasesAt(move).destroy(watched, { plan: old, engine, backAt: newWords(move) }),
  );
  return "stop" in gone ? gone : { value: gone.value.recordsLeft };
}

/** What the move alone needed, of the files the server's side kept on this computer. */
const OWN_FILES = [
  "plan.yaml",
  "move.json",
  "files.json",
  "requirements.yaml",
  "undo-plan.yaml",
] as const;

async function finish(move: BackMove, options: FinishRetargetOptions): Promise<RetargetResult> {
  const { base, cloud, deps, fresh, old } = move;
  const { root } = deps.paths;
  const words = newWords(move);
  const { finishing, removed } = await readMoveRecord(move);
  if (finishing !== true) {
    await requireServed(move);
    deps.reporter.info(
      `The app is served from ${words}. This deletes its infrastructure on ${cloud}, its data there included, and there is no way back after it. Run \`${FINISH_COMMAND}\` again if it stops halfway.`,
    );
  }
  let left: readonly string[] = [];
  if (removed !== true) {
    await adoptRecords(move);
    const gone = await destroyOld(move, options, finishing === true);
    if ("stop" in gone) return gone.stop;
    left = gone.value;
    await noteMove(move, { removed: true });
  }

  // The server's files in the place of the cloud's.
  const { dir } = old.infra;
  const moving = base.plan.infra.dir;
  const { retarget: _done, ...kept } = base.plan;
  const at = deps.clock.now().toISOString();
  const plan: DeployPlan = {
    ...kept,
    infra: { ...kept.infra, dir },
    cost: endBilling(kept.cost, moveOf(base).from.running ?? [], at),
    updatedAt: at,
  };
  const before = await filesInGit(deps, [dir, moving, runtimeDir(old)]);
  const files = [
    ...(await renderFiles(base, undefined, plan)),
    ...(await writeStorageFiles(base, plan)),
  ];
  const lock = await readTextIfExists(join(root, moving, ".terraform.lock.hcl"));
  await rm(join(root, dir), { recursive: true, force: true });
  await writeRenderedFiles(root, files, { version: deps.version });
  const locked = `${dir}/.terraform.lock.hcl`;
  if (lock !== undefined) await writeFileAtomic(join(root, locked), lock);
  const now = new Set([...files.map(({ path }) => path), ...(lock === undefined ? [] : [locked])]);
  const gone = before.filter((path) => !now.has(path));
  for (const path of gone) await rm(join(root, path), { force: true });
  await keepMovingFiles(fresh, deps, OWN_FILES);
  await endMoveServers(deps, base.servers.next);
  await writePlan(deps, deps.paths.files.plan, plan);
  await forgetMovingFiles(deps);
  await rm(join(root, moving), { recursive: true, force: true });
  await deps.state.markPhase("retarget", "ok", `moved to ${plan.target.provider}`);
  const session = { ...base, deps, plan };
  await auditStep(session, "finished", `the app's infrastructure on ${cloud} is deleted`);
  deps.reporter.success(`The move of ${plan.app.name} to ${words} is finished.`);
  await resumeCheck(deps, base.github, plan, { command: "opscrew provision", phase: "retarget" });
  const paths = [...new Set([planFilePath(session), ...now, ...gone])];
  const publish = await publishFiles(session, plan, paths, "The move is finished");
  return { step: "finished", done: true, next: [publish, ...left] };
}

/** `opscrew retarget --finish` of a move from a cloud, once the app is served from the server. */
export async function finishBackMove(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: FinishRetargetOptions,
): Promise<RetargetResult> {
  requireFinishable(plan, options);
  return runPhase(deps, "retarget", async () => {
    const side = await recordedBack(deps, plan, { ...options, command: FINISH_COMMAND });
    const move = await openBack(side, options);
    const result = await finish(move, options);
    warnUnusedApproval(move.base);
    return result;
  });
}

/** What Cloudflare changes so that the domain leads to the cloud as before; nothing when it does. */
async function recordsToBring(
  side: BackSide,
  zone: ManagedDnsZone,
  before: readonly SavedDnsRecord[],
) {
  const { plan } = side.base;
  const { domain = "" } = plan.dns;
  const issuers = CAA_ISSUERS[edgeProxy(plan)];
  const names = [...new Set(visitorRecords(side).map(({ name }) => normalizeHostName(name)))];
  const listed = await Promise.all(
    names.map((name) => zone.client.listDnsRecords(zone.zoneId, { name })),
  );
  const mine = (comment: string | undefined) => comment === OPSCREW_MANAGED_COMMENT;
  const now = listed.flat().filter(
    ({ comment, content, name, type }) =>
      (ADDRESS_TYPES.has(type) &&
        // The user's own `www.` record stays.
        (normalizeHostName(name) === normalizeHostName(domain) || mine(comment))) ||
      // The switch let the server get the domain's certificate, and a CNAME stands alone.
      (type === "CAA" && mine(comment) && issuers.some((one) => content.includes(`"${one}"`))),
  );
  const key = ({ content, name, type }: { content: string; name: string; type: string }) =>
    `${normalizeHostName(name)} ${type} ${comparable(type, content)}`;
  const there = new Set(now.map(key));
  const wanted = new Set(before.map(key));
  const create = before.filter((record) => !there.has(key(record)));
  const remove = now
    .filter((record) => !wanted.has(key(record)))
    .map(({ content, id, type }) => ({ content, id, type }));
  return create.length === 0 && remove.length === 0 ? undefined : { create, remove };
}

/** Where the app answers at the cloud, whatever its domain says. */
async function placeAtCloud(side: BackSide) {
  const { outputs } = await atCloud(side);
  const endpoint = phasesAt(side).endpoint(outputs);
  return endpoint === undefined ? undefined : { endpoint, staticIp: outputs.static_ip };
}

/** Where `domain` leads from this computer. */
async function whereLeads(
  side: BackSide,
  domain: string,
): Promise<"back" | "away" | "hidden" | "nowhere"> {
  const { services, servers } = side.base;
  const now = await (services.resolve ?? systemResolve)(domain).catch((): string[] => []);
  if (now.length === 0) return "nowhere";
  const { ipv4, ipv6 } = servers.next ?? {};
  if (now.some((ip) => ip === ipv4 || ip === ipv6)) return "away";
  const at = await placeAtCloud(side);
  if (at === undefined) return "hidden";
  return (await leadsToCloud(services, at, domain, now)) ? "back" : "hidden";
}

/**
 * Whether visitors may be at the new server: after the switch, but also when a run was cut between the
 * change of the domain's records and its note, or when the user changed them without saying so.
 */
async function visitorsThere(side: BackSide): Promise<boolean> {
  const { base, cloud } = side;
  const { step, oldAppStoppedAt } = moveOf(base);
  if (step === "switched") return true;
  if (stepBefore(step, "migrated")) return false;
  const { domain } = base.plan.dns;
  try {
    if ((await serverZone(side)) !== undefined) return await sentAlready(side);
    // Without a domain the users may have been given the new address.
    if (domain === undefined) return oldAppStoppedAt !== undefined;
    return (await whereLeads(side, domain)) !== "back";
  } catch (error) {
    const clean = await withoutAddresses(base);
    const reason = base.deps.redactor.redact(clean(reasonOf(error))).replace(/\.$/, "");
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew couldn't read where ${domain ?? "the domain"} leads (${reason}), so it doesn't know whether visitors are on ${newWords(side)} already. It changed and started nothing; the app on ${cloud} is as it was.`,
      { hint: `Run \`${ABORT_COMMAND}\` again in a few minutes.`, cause: error },
    );
  }
}

/** Whether the app answers at the cloud's own address. */
async function answersAtCloud(side: BackSide): Promise<boolean> {
  const { base, old } = side;
  const { cloudProbe = askApp } = base.services;
  const at = await placeAtCloud(side);
  if (at === undefined) return false;
  const { domain } = old.dns;
  const status = await cloudProbe({
    address: at.endpoint,
    path: requireWebProcess(old, "the move").healthPath,
    ...(domain === undefined ? {} : { domain }),
  });
  return status >= 200 && status < 300;
}

/** Whether the app answers at the cloud within 5 minutes. */
async function waitAtCloud(side: BackSide): Promise<boolean> {
  const answers = await pollUntil(
    async () => ((await answersAtCloud(side).catch(() => false)) ? true : undefined),
    { timeoutMs: 5 * 60_000, intervalMs: 10_000, ...waitsOf(side.base.services) },
  );
  return answers === true;
}

/**
 * A way back that didn't work, with the visitors still at the new server: stops the app at the cloud,
 * starts the one there again and gives the error to throw. The abort's mark goes last, so that a cut
 * in it leaves `--abort` to go on.
 */
async function undoBack(move: BackMove, error: unknown): Promise<OpsCrewError> {
  const { base, cloud } = move;
  const { deps } = base;
  const words = newWords(move);
  const clean = await withoutAddresses(base);
  const say = (one: unknown) => deps.redactor.redact(clean(reasonOf(one))).replace(/\.$/, "");
  const cause = asOpsCrewError(error);
  // It isn't, once the app there runs again.
  const why = say(cause).replace(", so your app is offline", "");
  const started = moveOf(base).oldAppStoppedAt === undefined;
  try {
    try {
      await stopOld(move);
    } catch (stopping) {
      // One that did start there would work beside the other.
      if (started) throw stopping;
      deps.reporter.warn(
        `OpsCrew couldn't check that the app on ${cloud} is stopped (${say(stopping)}). Look in its console whether it runs.`,
      );
    }
    if (started) {
      await saveMove(base, { ...moveOf(base), oldAppStoppedAt: deps.clock.now().toISOString() });
    }
    const fresh = moveSide(base, "new");
    await audited(base, "start app", words, () => fresh.startApp(base));
    await waitHealthy(base, fresh);
    await fresh.markMove?.(base, undefined);
  } catch (again) {
    return new OpsCrewError(
      cause.code,
      `${why}. OpsCrew couldn't bring the app on ${words} back either (${say(again)}), so your app may be offline. Nothing was deleted.`,
      { hint: `Run \`${ABORT_COMMAND}\` again: it goes on from there.`, cause: error },
    );
  }
  const { abort: _mark, ...rest } = moveOf(base);
  await saveMove(base, rest);
  return new OpsCrewError(
    cause.code,
    `${why}. The app runs on ${words} again, with its data. Nothing was deleted.`,
    {
      hint: `Look at the app on ${cloud}, then run \`${ABORT_COMMAND}\` again, or \`${FINISH_COMMAND}\` to keep the app on ${words}.`,
      cause: error,
    },
  );
}

/**
 * With visitors at the new server: asks once for the way back, stops the app there, starts the one at
 * the cloud and brings its records back. From the approval on the move counts as switched, so that a
 * run that is cut goes on here.
 */
async function goBack(move: BackMove): Promise<RetargetResult | undefined> {
  const { base, cloud, old } = move;
  const { deps } = base;
  const { domain } = base.plan.dns;
  const app = old.app.name;
  const words = newWords(move);
  const zone = await serverZone(move);
  const { before = [] } = await readMoveRecord(move);
  if (zone !== undefined && before.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This computer has no record of where ${domain} led before the switch, so OpsCrew can't point it back. Nothing was changed.`,
      { hint: `Run \`${ABORT_COMMAND}\` on the computer that switched it.` },
    );
  }
  const records = zone === undefined ? undefined : await recordsToBring(move, zone, before);
  const byHand = zone === undefined && domain !== undefined;
  const repeat = moveOf(base).abort !== undefined;
  // Whether the visitors are still at the new server, so that a way back that fails can be undone.
  const undoable =
    records !== undefined ||
    domain === undefined ||
    (zone === undefined && (!repeat || (await whereLeads(move, domain)) === "away"));
  let approved: string | undefined;
  // Asked once: from then on the app at the cloud may take writes again.
  if (!repeat || records !== undefined) {
    const { startedAt } = moveOf(base);
    const zoneId = zone?.zoneId ?? null;
    const body = { action: "retarget-go-back", app, startedAt, zoneId, records: records ?? null };
    const hash = sha256Hex(canonicalJson(body));
    const instead = (records?.remove ?? []).map(({ type, content }) => `${type} → ${content}`);
    const details = [
      `Going back to ${cloud}:`,
      `  1. Stop the app on ${words}.${lostByAbort(move)}`,
      `  2. Start the app on ${cloud}, with its data as it was before the switch.`,
      ...(records === undefined
        ? []
        : [
            `  3. In Cloudflare, in one step: ${[
              ...records.create.map(({ type, name, content }) => `${type} ${name} → ${content}`),
              ...(instead.length === 0 ? [] : [`delete ${instead.join(", ")}`]),
            ].join("; ")}.`,
          ]),
      ...(byHand
        ? [
            `  3. You point ${domain} at ${cloud} again at your DNS provider. Visitors who still reach ${words} until then get an error.`,
          ]
        : []),
      `Plan hash (SHA-256): ${hash}`,
    ].join("\n");
    deps.reporter.info(details);
    if (!appliesNow(base, hash)) {
      const offline = `An earlier run began the way back: the app on ${words} may be stopped, and visitors who reach it get an error until this is done.`;
      return pendingStop(base, hash, ["--confirm", app], repeat ? [offline] : []);
    }
    const approval = await deps.approvals.request({
      kind: records === undefined ? "host-apply" : "cloudflare-apply",
      title: `Go back to ${cloud}`,
      details,
      planHash: hash,
      confirmPhrase: app,
    });
    if (!approval.approved) {
      if (repeat) {
        throw await undoBack(
          move,
          new OpsCrewError("APPROVAL_REFUSED", "The way back was not approved."),
        );
      }
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The way back was not approved. Nothing was changed; the app stays on ${words}.`,
        { hint: `Run \`${ABORT_COMMAND}\` again, or \`${FINISH_COMMAND}\` to keep the app there.` },
      );
    }
    approved = hash;
    await saveMove(base, { ...moveOf(base), step: "switched", abort: { step: "started" } });
  }
  try {
    if (moveOf(base).oldAppStoppedAt === undefined) {
      // An app without data, which a run that was cut may have stopped at the cloud.
      await holdNewApp(base);
      await startOld(move);
    } else await startAgain(move);
    deps.reporter.step(`Checking the app on ${cloud} (up to 5 minutes)`);
    // Before a visitor is sent there, and before anything is deleted.
    if (!(await waitAtCloud(move))) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The app on ${cloud} didn't answer its health check within 5 minutes.${undoable ? "" : ` Nothing was deleted on ${words}, where the app is stopped.`}`,
        { hint: `Look at the app's logs there, then run \`${ABORT_COMMAND}\` again.` },
      );
    }
  } catch (error) {
    throw undoable ? await undoBack(move, error) : error;
  }
  if (approved !== undefined && zone !== undefined && records !== undefined) {
    await deps.approvals.assertApprovedCloudflarePlan(approved);
    const again = await recordsToBring(move, zone, before);
    if (canonicalJson(again ?? null) !== canonicalJson(records)) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `The DNS records of ${domain} at Cloudflare changed since the plan was shown, so OpsCrew wrote none.`,
        { hint: `Run \`${ABORT_COMMAND}\` again to see what is there now.` },
      );
    }
    await zone.client.createZoneRecords(
      zone.zoneId,
      records.create.map(({ type, name, content, proxied, comment }) => ({
        type,
        name,
        content,
        proxied,
        ttl: 1,
        comment: comment ?? OPSCREW_MANAGED_COMMENT,
      })),
      records.remove.map(({ id }) => id),
    );
    await auditMove(base, {
      kind: "provider-call",
      action: "cloudflare dns records written",
      target: approved,
      decision: "approved",
      detail: `zone ${zone.zoneId}: ${domain} leads to ${cloud} again`,
    });
    deps.reporter.success(`${domain} leads to ${cloud} again.`);
  }
  if (!byHand || domain === undefined) return undefined;
  const at = await placeAtCloud(move);
  const record = at === undefined ? undefined : appRecord(domain, at.endpoint, "");
  const lines = record === undefined ? [] : [`  ${record.type} ${domain} → ${record.content}`];
  return awaitOldRecord(
    {
      base,
      from: words,
      to: cloud,
      known: at !== undefined,
      records: lines,
      leads: () => whereLeads(move, domain),
      closed: false,
    },
    domain,
  );
}

/**
 * Deletes the new server's side as `opscrew destroy --delete-data` does: the server OpsCrew made, or
 * only the app on the user's own; its bucket, its deploy secrets and what is in Cloudflare for it.
 */
async function destroyNew(
  move: BackMove,
  options: AbortRetargetOptions,
): Promise<OrStop<{ plan: DeployPlan; remaining: readonly string[] }>> {
  const { base, deps, fresh } = move;
  const { servers, services } = base;
  const { retarget, ...made } = base.plan;
  const early = stepBefore(moveOf(base).step, "created");
  if (early && made.target.provider === "own") {
    const stop = await moveSide(base, "new").remove(base, options.confirm ?? (async () => false));
    return stop === undefined ? { value: { plan: made, remaining: [] } } : { stop };
  }
  if (early && (await stateHoldsNothing(tfstateFile(fresh.paths)))) {
    return { value: { plan: made, remaining: [] } };
  }
  const file = join(fresh.paths.stateDir, "undo-plan.yaml");
  if (await exists(file)) {
    const kept = await readArtifact("plan", file);
    if (kept.deployment.destroyedAt !== undefined) return { value: { plan: kept, remaining: [] } };
  } else {
    const { startedAt = deps.clock.now().toISOString() } = retarget ?? {};
    const { lastApplyAt = startedAt } = made.deployment;
    await mkdir(dirname(file), { recursive: true });
    await writePlan(fresh, file, { ...made, deployment: { ...made.deployment, lastApplyAt } });
  }
  if (servers.next !== undefined) await recordServerAddress(fresh.paths, servers.next);
  const state: PhaseDeps["state"] = Object.assign(Object.create(deps.state), {
    // The app itself stays provisioned, at the cloud.
    markPhase: async () => deps.state.read(),
  });
  const paths = { ...fresh.paths, files: { ...fresh.paths.files, plan: file } };
  const gone = await orStop(base, { ...fresh, state, paths }, (watched) =>
    runDestroy(watched, {
      deleteData: true,
      moved: true,
      snapshot: false,
      services: destroyServices(services, made),
      ...(options.engine === undefined ? {} : { engine: options.engine }),
      ...(options.confirm === undefined ? {} : { confirm: options.confirm }),
    }),
  );
  if ("stop" in gone) return gone;
  const { remaining } = gone.value;
  return { value: { plan: await readArtifact("plan", file), remaining } };
}

/** The deploy files as the branch had them before the move; the paths that changed. */
async function oldDeployFiles(move: BackMove): Promise<string[]> {
  const { deps } = move;
  const { replaced = {} } = await readMoveRecord(move);
  const changed: string[] = [];
  for (const [path, text] of Object.entries(replaced)) {
    const file = join(deps.paths.root, path);
    if (text === null) {
      changed.push(...(await filesInGit(deps, [path])));
      await rm(file, { force: true });
    } else {
      if ((await readTextIfExists(file)) !== text) await writeFileAtomic(file, text);
      changed.push(path);
    }
  }
  return changed;
}

/**
 * After the copy, before anything starts or stops: the app at the cloud would come back without the
 * files that aren't in its bucket there any more, and the abort deletes the new bucket, which has them.
 */
async function requireFilesThere(side: BackSide): Promise<void> {
  const { base, cloud, deps, old } = side;
  const { abort: begun, startedAt, step } = moveOf(base);
  if (begun !== undefined || stepBefore(step, "migrated")) return;
  const bucket = base.plan.storage?.objectStorage?.bucket;
  if (bucket === undefined) return;
  const gone = await filesGone(side);
  if (gone === 0) return;
  const words = newWords(side);
  const one = gone === 1;
  const what = `${one ? "1 file" : `${gone} files`} that the move copied ${one ? "is" : "are"} no longer in the app's bucket on ${cloud}`;
  const where = `${one ? "It is" : "They are"} in the new bucket ${bucket} of the app on ${words}`;
  const hint = `Copy ${one ? "it" : "them"} back to the app's bucket on ${cloud}, then run \`${ABORT_COMMAND}\` again, or run \`${FINISH_COMMAND}\` to keep the app on ${words}.`;
  if (!deps.interactive) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${what}. ${where}, which \`${ABORT_COMMAND}\` deletes. Nothing was changed.`,
      { hint: `${hint} To go back without ${one ? "it" : "them"}, run the command in a terminal.` },
    );
  }
  const planHash = sha256Hex(
    canonicalJson({ action: "retarget-back-without-files", app: old.app.name, gone, startedAt }),
  );
  const details = [
    `${what}. ${where}.`,
    `If you go on, the app comes back on ${cloud} without ${one ? "it" : "them"}, and this abort then deletes the new bucket too: ${one ? "the file is" : "the files are"} lost for good.`,
    `To keep ${one ? "it" : "them"}, decline and copy ${one ? "it" : "them"} back first.`,
    `Hash (SHA-256): ${planHash}`,
  ].join("\n");
  deps.reporter.info(details);
  const approval = await deps.approvals.request({
    kind: "host-apply",
    title: `Go back to ${cloud} without ${one ? "1 file" : `${gone} files`} of the app`,
    details,
    planHash,
    confirmPhrase: old.app.name,
  });
  if (approval.approved) return;
  throw new OpsCrewError(
    "APPROVAL_REFUSED",
    `Going back without the app's files was not approved. Nothing was changed.`,
    { hint },
  );
}

async function abort(
  move: BackMove,
  options: AbortRetargetOptions,
  sent: boolean,
): Promise<RetargetResult> {
  const { base, cloud, deps, old } = move;
  const { root } = deps.paths;
  const words = newWords(move);
  if (sent) {
    const waits = await goBack(move);
    if (waits !== undefined) return waits;
  }
  if (moveOf(base).abort === undefined) {
    await saveMove(base, { ...moveOf(base), abort: { step: "started" } });
  }
  deps.reporter.step(`Deleting what the move made for ${words}`);
  const gone = await destroyNew(move, options);
  if ("stop" in gone) return gone.stop;
  const files = await oldDeployFiles(move);
  const made = [base.plan.infra.dir];
  if (providerBucket(base.plan) !== undefined) made.push(storageRootDir(base.plan));
  const inGit = await filesInGit(deps, made);
  for (const dir of made) await rm(join(root, dir), { recursive: true, force: true });
  const at = deps.clock.now().toISOString();
  const { running = [] } = moveOf(base).from;
  const known = new Set(old.approvals.map(({ planHash }) => planHash));
  const plan: DeployPlan = {
    ...old,
    approvals: [
      ...old.approvals,
      ...gone.value.plan.approvals.filter(({ planHash }) => !known.has(planHash)),
    ],
    cost: abortedCost(old.cost, running, base.plan.cost, at),
    updatedAt: at,
  };
  await writePlan(deps, deps.paths.files.plan, plan);
  await forgetMovingFiles(deps);
  await deps.state.markPhase("retarget", "skipped", `the move to ${words} was aborted`);
  const session = { ...base, deps, plan };
  await auditStep(session, "aborted", `the app stays on ${cloud}; what the move made is deleted`);
  await resumeCheck(deps, base.github, plan, { command: "opscrew provision", phase: "retarget" });
  if (await waitAtCloud(move)) {
    deps.reporter.success(`The move is aborted; ${plan.app.name} runs on ${cloud} as before.`);
  } else {
    deps.reporter.warn(
      `The move is aborted, but ${plan.app.name} didn't answer on ${cloud} within 5 minutes. Look at its logs there.`,
    );
  }
  const paths = [...files, ...inGit];
  const publish =
    paths.length === 0
      ? []
      : [
          `${await publishFiles(session, plan, [...paths, planFilePath(session)], "The move is aborted")} Until then pushes to ${plan.cicd.branch} may still try to deploy to ${words}, which fails.`,
        ];
  return { step: "aborted", done: true, next: [...publish, ...gone.value.remaining] };
}

/** `opscrew retarget --abort` of a move from a cloud: until `--finish`, also after the switch. */
export async function abortBackMove(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: AbortRetargetOptions,
): Promise<RetargetResult> {
  refuseLost(options);
  return runPhase(deps, "retarget", async () => {
    const side = await recordedBack(deps, plan, { ...options, command: ABORT_COMMAND });
    if ((await readMoveRecord(side)).finishing === true) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `\`${FINISH_COMMAND}\` already began to delete the app's infrastructure on ${side.cloud}, so the move can no longer be aborted.`,
        { hint: `Run \`${FINISH_COMMAND}\` to complete it.` },
      );
    }
    const sent = await visitorsThere(side);
    await requireFilesThere(side);
    if (!sent) {
      // Users first: nothing else is needed to start the app at the cloud again before the switch.
      await clearInterrupted(side);
      await startAgain(side);
    }
    const move = await openBack(side, options);
    const result = await abort(move, options, sent);
    warnUnusedApproval(move.base);
    return result;
  });
}
