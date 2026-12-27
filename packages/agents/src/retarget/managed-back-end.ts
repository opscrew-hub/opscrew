/**
 * The end of a move from AWS, Azure or Google Cloud to a server (feature 104, plan.md decision 10):
 * `--finish` deletes the app's infrastructure at the cloud and gives the server the app's usual
 * files, and `--abort` brings the app at the cloud back, until then also after the switch. Both go on
 * where a run of theirs stopped.
 */
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type { ApprovalRequest } from "@opscrew/contracts";
import {
  canonicalJson,
  exists,
  listText,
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
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { cloudOfPlan } from "../clouds";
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
import { partsFromBucket } from "../shared/cloud-bucket";
import { reasonOf } from "../shared/errors";
import { stateHoldsNothing } from "../shared/infra-state";
import { ADDRESS_TYPES, appRecord, comparable, type ManagedDnsZone } from "../shared/managed-dns";
import { placedEngine } from "../shared/managed-place";
import { runPhase } from "../shared/phase-status";
import { writeStorageFiles } from "./bucket";
import { appResources, isServerResource } from "./lost-provider";
import { keepsBucket } from "./managed-back-bucket";
import { cloudKind } from "./managed-back-check";
import { filesGone, filesLeft } from "./managed-back-copy";
import {
  type BackMove,
  type BackSide,
  newWords,
  openBack,
  recordedBack,
} from "./managed-back-side";
import { whyOldCantStart } from "./managed-back-stop";
import {
  backSides,
  bringCloudBack,
  isHalted,
  leftStopped,
  notBack,
  placeAtCloud,
  serverAtEnd,
  waitAtCloud,
} from "./managed-back-turn";
import { noteVisitors, serverZone, visitorRecords, whereLeads } from "./managed-back-where";
import { lostByAbort, requireServed } from "./managed-back-window";
import {
  awaitOldRecord,
  destroyServices,
  filesInGit,
  keepMovingFiles,
  refuseLost,
  removes,
  requireFinishable,
} from "./managed-end";
import { completeEnd, noteEnded } from "./managed-ended";
import { noteMove, type OrStop, orStop, readMoveRecord, type SavedDnsRecord } from "./managed-side";
import { bringBack, isWhole, orRunTo, TurnRefused, withoutNewer } from "./managed-turn";
import { endMoveServers } from "./servers";
import {
  auditMove,
  moveOf,
  planFilePath,
  renderFiles,
  saveMove,
  useLayout,
  warnUnusedApproval,
} from "./session";
import { moveSide } from "./sides";
import { appliesNow, pendingStop } from "./steps";
import { ABORT_COMMAND, FINISH_COMMAND, managedDns, RUN_COMMAND } from "./texts";
import type { AbortRetargetOptions, FinishRetargetOptions, RetargetResult } from "./types";
import { removeLeftoverDumps, stepBefore, withoutAddresses } from "./window";

/** Stops while the app's bucket at the cloud has files that the new one lacks. */
async function requireFilesTaken(move: BackMove): Promise<void> {
  const { base, cloud } = move;
  base.deps.reporter.step(`Looking at the app's files on ${cloud}`);
  const left = await filesLeft(move);
  if (left.length === 0) return;
  const one = left.length === 1;
  const names = left.length > 5 ? [...left.slice(0, 5), `${left.length - 5} more`] : left;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${one ? "1 file" : `${left.length} files`} in the app's bucket on ${cloud} changed after the move copied it, so ${one ? "it is" : "they are"} only there: ${listText(names)}. Nothing was deleted.`,
    {
      hint: `Copy what the app needs of ${one ? "it" : "them"} to its new bucket yourself, and delete ${one ? "that file" : "those files"} in the one on ${cloud}, in its console. Then run \`${FINISH_COMMAND}\` again.`,
    },
  );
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
      // Last: until then the app may have written there.
      if (!began && removes(request)) await requireFilesTaken(move);
      const record = await deps.approvals.request(request);
      if (record.approved && removes(request)) await noteMove(move, { finishing: true });
      return record;
    },
  });
  const gone = await orStop(base, { ...deps, approvals }, (watched) =>
    cloudOfPlan(move.old).destroy(watched, {
      plan: old,
      engine,
      backAt: newWords(move),
      moved: { command: FINISH_COMMAND, keepsBucket: keepsBucket(old) },
    }),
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
  "ended.json",
] as const;

async function finish(move: BackMove, options: FinishRetargetOptions): Promise<RetargetResult> {
  const { base, cloud, deps, fresh, old } = move;
  const { root } = deps.paths;
  const words = newWords(move);
  const { finishing, left: known = [], removed } = await readMoveRecord(move);
  if (finishing !== true) {
    await requireServed(move);
    deps.reporter.info(
      `The app is served from ${words}. This deletes its infrastructure on ${cloud}${cloudKind(old) === undefined ? "" : ", its database there included"}, and there is no way back after it.${partsFromBucket(old) ? "" : ` The app's bucket on ${cloud} stays, with its files.`} Run \`${FINISH_COMMAND}\` again if it stops halfway.`,
    );
  }
  let left: readonly string[] = known;
  if (removed !== true) {
    await adoptRecords(move);
    const gone = await destroyOld(move, options, finishing === true);
    if ("stop" in gone) return gone.stop;
    left = gone.value;
    await noteMove(move, { removed: true, left: [...left] });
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
  const session = { ...base, deps, plan };
  const ended = {
    step: "finished" as const,
    phase: `moved to ${plan.target.provider}`,
    detail: `the app's infrastructure on ${cloud} is deleted`,
    dirs: [moving],
    paths: [...new Set([planFilePath(session), ...now, ...gone])],
    next: [...left],
  };
  await noteEnded(deps, ended);
  await writePlan(deps, deps.paths.files.plan, plan);
  deps.reporter.success(`The move of ${plan.app.name} to ${words} is finished.`);
  return completeEnd(session, plan, ended);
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

/**
 * Whether visitors may be at the new server: after the switch, but also when a run was cut between the
 * change of the domain's records and its note, or when the user changed them without saying so.
 */
async function visitorsThere(side: BackSide): Promise<boolean> {
  const { base, cloud } = side;
  if (moveOf(base).step === "switched") return true;
  // Neither OpsCrew nor the user had a record to change yet.
  if ((await backSides(side).read()).visitors === "from") return false;
  const { domain } = base.plan.dns;
  const { at, error } = await noteVisitors(side);
  // The user was shown the record, or the new address: no lookup from here says that nobody used it.
  if (!managedDns(base.plan)) return true;
  if (error !== undefined) {
    const clean = await withoutAddresses(base);
    const reason = base.deps.redactor.redact(clean(reasonOf(error))).replace(/\.$/, "");
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew couldn't read where ${domain} leads (${reason}), so it doesn't know whether visitors are on ${newWords(side)} already. It changed and started nothing; the app on ${cloud} is as it was.`,
      { hint: `Run \`${ABORT_COMMAND}\` again in a few minutes.`, cause: error },
    );
  }
  return at !== "cloud";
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
  const early = stepBefore(moveOf(base).step, "migrated");
  const sides = backSides(move);
  // An earlier way back stopped the app on the server, and may have been cut while it was undone.
  const halted = await isHalted(move);
  // Before anything stops: with the cloud out of reach, both apps would be off.
  const gone = await whyOldCantStart(move);
  if (gone !== undefined) {
    const brought = await orRunTo(sides, new TurnRefused("gone", { gone }));
    throw await notBack(move, brought, { halted });
  }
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
      if (halted && (!sides.data || isWhole(await sides.read()))) {
        const no = new OpsCrewError("APPROVAL_REFUSED", "The way back was not approved.");
        throw await notBack(move, await orRunTo(sides, no), { halted });
      }
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The way back was not approved. Nothing was changed${halted || early ? "" : `; the app stays on ${words}`}.`,
        {
          hint: `Run \`${ABORT_COMMAND}\` again, or \`${early ? RUN_COMMAND : FINISH_COMMAND}\` to ${early ? "go on with the move" : "keep the app there"}.`,
        },
      );
    }
    approved = hash;
    await saveMove(base, { ...moveOf(base), step: "switched", abort: { step: "started" } });
    // It covers what the app there wrote until now, and not what one writes that is started again.
    await sides.note({ newest: withoutNewer((await sides.read()).newest, "to") });
  }
  const brought = await bringBack(sides, { loses: true });
  if (brought.at !== "from") throw await notBack(move, brought, { halted });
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
    await sides.note({ visitors: "unsure", newest: "from" });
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
    await sides.note({ visitors: "from" });
    deps.reporter.success(`${domain} leads to ${cloud} again.`);
  }
  if (!byHand || domain === undefined) return undefined;
  await sides.note({ visitors: "unsure", newest: "from" });
  const leads = { cloud: "back", server: "away", hidden: "hidden", nowhere: "nowhere" } as const;
  const at = await placeAtCloud(move);
  const record = at === undefined ? undefined : appRecord(domain, at.endpoint, "");
  const lines = record === undefined ? [] : [`  ${record.type} ${domain} → ${record.content}`];
  const waits = await awaitOldRecord(
    {
      base,
      from: words,
      to: cloud,
      known: at !== undefined,
      records: lines,
      leads: async () => leads[await whereLeads(move, domain)],
      closed: () => false,
      sides,
    },
    domain,
  );
  // The copy stays until then: it is what is left if the cloud's app dies.
  if (waits !== undefined) return waits;
  // That may have taken a while: the app has to answer there still, and the other to be stopped.
  const still = await bringBack(sides);
  if (still.at !== "from") throw await notBack(move, still, { halted: false });
  return undefined;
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
  const own = made.target.provider === "own";
  if (early && own) {
    if ((await serverAtEnd(move)) !== "there") {
      const left = `What OpsCrew had set up on ${newWords(move)}: the server gave no answer, so OpsCrew removed nothing there.`;
      return { value: { plan: made, remaining: [left] } };
    }
    const stop = await moveSide(base, "new").remove(base, options.confirm ?? (async () => false));
    return stop === undefined ? { value: { plan: made, remaining: [] } } : { stop };
  }
  if (early && (await stateHoldsNothing(tfstateFile(fresh.paths)))) {
    return { value: { plan: made, remaining: [] } };
  }
  const file = join(fresh.paths.stateDir, "undo-plan.yaml");
  const kept = (await exists(file)) ? await readArtifact("plan", file) : undefined;
  if (kept?.deployment.destroyedAt !== undefined) return { value: { plan: kept, remaining: [] } };
  // One that an earlier run deleted is out of the state, and nothing on it matters any more.
  const held =
    own ||
    (await appResources(base).then(
      (found) => found.some(isServerResource),
      // A state that can't be read says nothing: ask the server.
      () => true,
    ));
  const server = held ? await serverAtEnd(move) : "deleted";
  if (kept === undefined) {
    // A server that OpsCrew made goes with everything on it; the user's own stays.
    if (own && server === "there") await removeLeftoverDumps(base, ["new"]);
    const { startedAt = deps.clock.now().toISOString() } = retarget ?? {};
    const { lastApplyAt = startedAt } = made.deployment;
    await mkdir(dirname(file), { recursive: true });
    await writePlan(fresh, file, { ...made, deployment: { ...made.deployment, lastApplyAt } });
  }
  if (servers.next !== undefined) await recordServerAddress(fresh.paths, servers.next);
  // From the first approved removal on the server may be gone: see {@link abortBackMove}.
  const approvals: PhaseDeps["approvals"] = Object.assign(Object.create(fresh.approvals), {
    request: async (request: ApprovalRequest) => {
      const record = await fresh.approvals.request(request);
      if (record.approved && removes(request)) await noteMove(move, { removing: true });
      return record;
    },
  });
  const state: PhaseDeps["state"] = Object.assign(Object.create(deps.state), {
    // The app itself stays provisioned, at the cloud.
    markPhase: async () => deps.state.read(),
  });
  const paths = { ...fresh.paths, files: { ...fresh.paths.files, plan: file } };
  const gone = await orStop(base, { ...fresh, approvals, state, paths }, (watched) =>
    runDestroy(watched, {
      deleteData: true,
      moved: true,
      snapshot: false,
      again: ABORT_COMMAND,
      ...(server === "there" ? {} : { serverOff: server }),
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
  const words = newWords(move);
  if (sent) {
    const waits = await goBack(move);
    if (waits !== undefined) return waits;
  }
  if (moveOf(base).abort === undefined) {
    await saveMove(base, { ...moveOf(base), abort: { step: "started" } });
  }
  const sides = backSides(move);
  // From here on the copy may be a part, on which the app never starts again.
  if ((await sides.read()).copy !== "none") await sides.note({ copy: "emptying" });
  deps.reporter.step(`Deleting what the move made for ${words}`);
  const gone = await destroyNew(move, options);
  if ("stop" in gone) return gone.stop;
  const files = await oldDeployFiles(move);
  const made = [base.plan.infra.dir];
  if (providerBucket(base.plan) !== undefined) made.push(storageRootDir(base.plan));
  const inGit = await filesInGit(deps, made);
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
  const session = { ...base, deps, plan };
  const paths = [...files, ...inGit];
  const ended = {
    step: "aborted" as const,
    phase: `the move to ${words} was aborted`,
    detail: `the app stays on ${cloud}; what the move made is deleted`,
    dirs: made,
    paths: paths.length === 0 ? [] : [...paths, planFilePath(session)],
    after: `Until then pushes to ${plan.cicd.branch} may still try to deploy to ${words}, which fails.`,
    next: [...gone.value.remaining],
  };
  const answers = await waitAtCloud(move);
  await noteEnded(deps, ended);
  await writePlan(deps, deps.paths.files.plan, plan);
  if (answers) {
    deps.reporter.success(`The move is aborted; ${plan.app.name} runs on ${cloud} as before.`);
  } else {
    deps.reporter.warn(
      `The move is aborted, but ${plan.app.name} didn't answer on ${cloud} within 5 minutes. Look at its logs there.`,
    );
  }
  return completeEnd(session, plan, ended);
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
    // Once a run began to remove the server, the app at the cloud serves: nothing asks the server more.
    const removing = (await readMoveRecord(side)).removing === true;
    const sent = !removing && (await visitorsThere(side));
    if (!removing) await requireFilesThere(side);
    if (!sent && !removing) {
      // Users first: nothing else is needed to start the app at the cloud again before the switch.
      if (await leftStopped(side)) {
        await bringCloudBack(side);
        await removeLeftoverDumps(side.base, ["new"]);
      }
    }
    const move = await openBack(side, options);
    const result = await abort(move, options, sent);
    warnUnusedApproval(move.base);
    return result;
  });
}
