/**
 * The end of a move to a cloud (feature 104, FR-10410): `--finish` deletes the old side and gives
 * the new one the app's usual files, and `--abort` brings the old side back, until then also after
 * the switch. Both go on where a run of theirs stopped.
 */

import { cp, mkdir, rename, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type { ApprovalRequest } from "@opscrew/contracts";
import {
  canonicalJson,
  exists,
  isUserFacingError,
  normalizeHostName,
  OpsCrewError,
  readTextIfExists,
  sha256Hex,
  tfstateFile,
  upperFirst,
  writeFileAtomic,
} from "@opscrew/core";
import { type RenderedFile, runtimeDir } from "@opscrew/iac-templates";
import { type DeployPlan, isCloudProvider, readArtifact } from "@opscrew/plan-schema";
import { resumeCheck } from "../check/provision";
import type { PhaseDeps } from "../context";
import { LIFT_PROTECTION_TITLE } from "../destroy/deletion";
import { runDestroy } from "../destroy/run";
import type { DestroyServices } from "../destroy/types";
import { commandFlags } from "../environments/choice";
import { publishDeploySetup } from "../provision/publish";
import {
  abortedCost,
  endBilling,
  recordServerAddress,
  restoreOldConnection,
  writePlan,
  writeRenderedFiles,
} from "../shared";
import { reasonOf } from "../shared/errors";
import { trackedFiles } from "../shared/github";
import { ADDRESS_TYPES, comparable, type ManagedDnsZone } from "../shared/managed-dns";
import { runPhase } from "../shared/phase-status";
import { pollUntil } from "../shared/wait";
import { reportAborted } from "./abort";
import { openCloudMove, recordedSide } from "./managed";
import { finishCloud } from "./managed-copy";
import {
  bringOldBack,
  clearLeft,
  oldAnswers,
  restCloud,
  resumeCloud,
  whyOldCantStart,
} from "./managed-rest";
import {
  type CloudMove,
  type CloudSide,
  cloudDatabaseOf,
  cloudZone,
  destroyCloud,
  forgetMovingFiles,
  movingDir,
  movingWorkflowText,
  noteMove,
  phasesOf,
  readMoveRecord,
  type SavedDnsRecord,
  stateIn,
} from "./managed-side";
import { clearInterrupted, goneHint, lostByAbort, requireServed } from "./managed-switch";
import { oldAddresses, visitorsAt, whereLeads } from "./managed-where";
import { endMoveServers } from "./servers";
import {
  auditMove,
  auditStep,
  type MoveSession,
  moveOf,
  planFilePath,
  reinit,
  saveMove,
  waitsOf,
  warnUnusedApproval,
} from "./session";
import { placeWords, sideWords } from "./sides";
import { appliesNow, pendingStop } from "./steps";
import { ABORT_COMMAND, FINISH_ABORT_HINT, FINISH_COMMAND, RUN_COMMAND } from "./texts";
import type {
  AbortRetargetOptions,
  FinishRetargetOptions,
  RetargetResult,
  RetargetServices,
} from "./types";
import {
  asOpsCrewError,
  removeLeftoverDumps,
  restartOldApp,
  stepBefore,
  withoutAddresses,
} from "./window";

const sidesOf = (side: Pick<CloudSide, "plan">, old: DeployPlan) => ({
  from: old.target.provider,
  to: side.plan.target.provider,
});

/** The old side's plan while `opscrew destroy` deletes that side, beside the new side's files. */
const oldPlanFile = (side: Pick<CloudSide, "fresh">) =>
  join(side.fresh.paths.stateDir, "old-plan.yaml");

/** What `opscrew destroy` takes of the move's services, for the old side's provider. */
export function destroyServices(services: RetargetServices, old: DeployPlan): DestroyServices {
  const { provider } = old.target;
  const at = isCloudProvider(provider)
    ? { provider: services.providers?.[provider], servers: services.servers?.[provider] }
    : {};
  const all = { ...services, providers: undefined, ...at };
  if (!("servers" in at)) all.servers = undefined;
  // Without the absent ones: `undefined` isn't a service.
  return Object.fromEntries(
    Object.entries(all).filter(([, service]) => service !== undefined),
  ) as DestroyServices;
}

/** Whether `request`, of the old side's removal, deletes something: from there on it only goes on. */
export const removes = ({ allowDestroy, kind }: ApprovalRequest): boolean =>
  allowDestroy === true || kind === "host-apply" || kind === "stack-apply";

/** Deletes the old side as `opscrew destroy` does; a finished one is recorded in its plan's file. */
async function destroyOldSide(
  side: CloudSide,
  old: DeployPlan,
  options: FinishRetargetOptions,
): Promise<{ plan: DeployPlan; remaining: string[]; snapshotId?: string }> {
  const { deps, services, servers } = side.base;
  const file = oldPlanFile(side);
  if (await exists(file)) {
    const kept = await readArtifact("plan", file);
    if (kept.deployment.destroyedAt !== undefined) return { plan: kept, remaining: [] };
  } else {
    await mkdir(side.fresh.paths.stateDir, { recursive: true });
    await writePlan(deps, file, old);
  }
  // The old side as provision knew it: its login in the usual place, and its address.
  await restoreOldConnection(deps.paths, sidesOf(side, old));
  if (servers.from !== undefined) await recordServerAddress(deps.paths, servers.from);
  const state: PhaseDeps["state"] = Object.assign(Object.create(deps.state), {
    // The app itself stays provisioned, at the cloud.
    markPhase: async () => deps.state.read(),
  });
  // `--abort` stays possible until the removal itself is approved.
  const approvals: PhaseDeps["approvals"] = Object.assign(Object.create(deps.approvals), {
    request: async (request: ApprovalRequest) => {
      const record = await deps.approvals.request(request);
      if (record.approved && removes(request)) await noteMove(side, { finishing: true });
      if (record.approved && request.title.startsWith(LIFT_PROTECTION_TITLE)) {
        await noteMove(side, { unprotected: true });
      }
      return record;
    },
  });
  const { remaining, snapshotId } = await runDestroy(
    {
      ...deps,
      state,
      approvals,
      paths: { ...deps.paths, files: { ...deps.paths.files, plan: file } },
    },
    {
      moved: true,
      services: destroyServices(services, old),
      ...(options.snapshot === undefined ? {} : { snapshot: options.snapshot }),
      ...(options.engine === undefined ? {} : { engine: options.engine }),
      ...(options.confirm === undefined ? {} : { confirm: options.confirm }),
    },
  );
  return {
    plan: await readArtifact("plan", file),
    remaining,
    ...(snapshotId === undefined ? {} : { snapshotId }),
  };
}

/** The new side's infrastructure files in the place of the old side's, with their state. */
async function swapInfrastructure(root: string, dir: string): Promise<void> {
  const from = movingDir(dir);
  if (!(await exists(stateIn(root, from)))) return;
  await rm(join(root, dir), { recursive: true, force: true });
  // The engine's own copy of the providers: the next `init` makes it again.
  await rm(join(root, from, ".terraform"), { recursive: true, force: true });
  await rename(join(root, from), join(root, dir));
}

/** What the move alone needed, of the files the new side kept on this computer. */
const OWN_FILES = ["plan.yaml", "move.json", "deploy.yml", "old-plan.yaml", "server.json"];

/** The new side's records and values in the place of the old side's. */
export async function keepMovingFiles(
  { paths: fresh }: Pick<PhaseDeps, "paths">,
  { paths }: Pick<PhaseDeps, "paths">,
  own: readonly string[] = OWN_FILES,
): Promise<void> {
  const moved: [string, string][] = [
    [fresh.stateDir, paths.stateDir],
    [fresh.projectHomeDir, paths.projectHomeDir],
  ];
  for (const [from, to] of moved) {
    if (!(await exists(from))) continue;
    await cp(from, to, {
      recursive: true,
      force: true,
      filter: (source) => !own.includes(relative(from, source)),
    });
  }
}

/** Publishes `paths` for `plan`; a failure is said, and what to do by hand is the next step. */
export async function publishFiles(
  session: MoveSession,
  plan: DeployPlan,
  paths: readonly string[],
  done: string,
): Promise<string> {
  const { deps, git, github } = session;
  const { branch } = plan.cicd;
  const byHand = `commit the changed files under opscrew/ and .github/ and open a pull request into ${branch} yourself, so the repository describes the deployment.`;
  try {
    const { prUrl, branch: pushed } = await publishDeploySetup(deps, {
      git,
      github,
      plan,
      paths,
      push: true,
      secretsStored: true,
      phase: "retarget",
    });
    return prUrl === undefined
      ? `Push the branch ${pushed} and open a pull request into ${branch}, so the repository describes the deployment.`
      : `Merge ${prUrl}, so the repository describes the deployment.`;
  } catch (error) {
    deps.reporter.warn(
      deps.redactor.redact(`${done}, but publishing the files failed: ${reasonOf(error)}.`),
    );
    return isUserFacingError(error) && error.hint !== undefined
      ? `${deps.redactor.redact(error.hint)} Then ${byHand}`
      : upperFirst(byHand);
  }
}

/** The files of `dirs` that Git has: what a side leaves in the repository. */
export const filesInGit = async (deps: PhaseDeps, dirs: readonly string[]): Promise<string[]> =>
  (await trackedFiles(deps, dirs)).map((path) => path.replaceAll("\\", "/"));

async function finish(
  move: CloudMove,
  old: DeployPlan,
  options: FinishRetargetOptions,
): Promise<RetargetResult> {
  const { base, cloud } = move;
  const { deps } = base;
  const { root } = deps.paths;
  const { from } = moveOf(base);
  const words = sideWords(from.target, "old");
  const { dir } = old.infra;
  const swapped =
    !(await exists(stateIn(root, movingDir(dir)))) && (await exists(stateIn(root, dir)));
  if (!swapped) {
    const served = await requireServed(move);
    if ("stop" in served) return served.stop;
    deps.reporter.info(movedNote(move, old));
  }
  const removed = await destroyOldSide(move, old, options);
  if (!swapped) {
    const db = await cloudDatabaseOf(move);
    if (db !== undefined) await finishCloud(db);
  }

  // The new side's files in the place of the old side's.
  const workflow = await workflowFile(move);
  const gone = await filesInGit(deps, [dir, runtimeDir(old)]);
  const rendered = (await readMoveRecord(move)).files ?? [];
  await swapInfrastructure(root, dir);
  await rm(join(root, runtimeDir(old)), { recursive: true, force: true });
  await writeRenderedFiles(root, [workflow], { version: deps.version });
  await keepMovingFiles(move.fresh, deps);
  const approved = new Set(move.plan.approvals.map(({ planHash }) => planHash));
  const until = removed.plan.deployment.destroyedAt ?? deps.clock.now().toISOString();
  const plan: DeployPlan = {
    ...move.plan,
    infra: { ...move.plan.infra, dir },
    approvals: [
      ...move.plan.approvals,
      ...removed.plan.approvals.filter(({ planHash }) => !approved.has(planHash)),
    ],
    cost: endBilling(move.plan.cost, from.running ?? [], until),
    updatedAt: deps.clock.now().toISOString(),
  };
  await writePlan(deps, deps.paths.files.plan, plan);
  await endMoveServers(deps, undefined);
  await forgetMovingFiles(deps);
  await deps.state.markPhase("retarget", "ok", `moved to ${cloud}`);
  await auditStep(base, "finished", `the old side is removed; the app runs on ${cloud}`);
  deps.reporter.success(`The move of ${plan.app.name} to ${cloud} is finished.`);
  await resumeCheck(deps, base.github, plan, { command: "opscrew provision", phase: "retarget" });
  const infra = rendered.map((path) => path.replace(`${movingDir(dir)}/`, `${dir}/`));
  const paths = [...new Set([workflow.path, planFilePath(base), ...infra, ...gone])];
  const publish = await publishFiles(base, plan, paths, "The move is finished");
  const remaining = [
    ...removed.remaining,
    ...(isCloudProvider(from.target.provider)
      ? []
      : [
          `The app's data on ${words} is still there. Delete it yourself once you no longer need it.`,
        ]),
  ];
  return {
    step: "finished",
    done: true,
    ...(removed.snapshotId === undefined ? {} : { snapshotId: removed.snapshotId }),
    next: [publish, ...remaining],
  };
}

/** Said before the old side goes. */
function movedNote({ base, cloud }: CloudMove, old: DeployPlan): string {
  const words = sideWords(old.target, "old");
  return `The app is served from ${cloud}. This removes it from ${words}, and there is no way back after it.${isCloudProvider(old.target.provider) ? ` ${upperFirst(words)} is deleted with its data; what the app wrote since the switch is only on ${cloud}.` : ""} Run \`${base.command}\` again if it stops halfway.`;
}

/** The new side's deploy workflow at its real place. */
async function workflowFile(move: CloudMove): Promise<RenderedFile> {
  const { plugin } = await phasesOf(move).plugin(move.fresh);
  return {
    path: move.plan.cicd.workflowPath,
    content: await movingWorkflowText(move),
    kind: "workflow",
    ...(plugin.workflowTemplate === undefined ? {} : { template: plugin.workflowTemplate }),
  };
}

/** Stops `--finish` of a move with a cloud on one side before its switch, or once it is aborted. */
export function requireFinishable(plan: DeployPlan, options: FinishRetargetOptions): void {
  const { abort, step } = plan.retarget ?? {};
  const there = placeWords(plan.target);
  if (abort !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The move is being aborted, so it cannot be finished. Nothing was changed.",
      { hint: FINISH_ABORT_HINT },
    );
  }
  refuseLost(options);
  if (step !== "switched") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Traffic does not go to ${there} yet, so the move cannot be finished. Nothing was changed.`,
      { hint: `Run \`${RUN_COMMAND}\` to continue the move, or \`${ABORT_COMMAND}\` to undo it.` },
    );
  }
}

/** `opscrew retarget --finish` of a move to a cloud, once the app is switched there. */
export async function finishCloudMove(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: FinishRetargetOptions,
): Promise<RetargetResult> {
  requireFinishable(plan, options);
  return runPhase(deps, "retarget", async () => {
    const { side, old } = await recordedSide(deps, plan, { ...options, command: FINISH_COMMAND });
    const move = await openCloudMove(side, old, options);
    const result = await finish(move, old, options);
    warnUnusedApproval(move.base);
    return result;
  });
}

/** `--server-lost` has no way on in a move with a cloud on one side. */
export function refuseLost(options: Pick<AbortRetargetOptions, "serverLost">): void {
  if (options.serverLost === undefined) return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    "--server-lost isn't for a move to a cloud or from one. Nothing was changed.",
    { hint: "Run the command without it." },
  );
}

/** The domain's records in Cloudflare that differ from the ones before the switch. */
async function recordsToBring(zone: ManagedDnsZone, before: readonly SavedDnsRecord[]) {
  const [first] = before;
  if (first === undefined) return undefined;
  const name = normalizeHostName(first.name);
  const now = (await zone.client.listDnsRecords(zone.zoneId, { name })).filter(({ type }) =>
    ADDRESS_TYPES.has(type),
  );
  const key = (record: Pick<SavedDnsRecord, "type" | "content">) =>
    `${record.type} ${comparable(record.type, record.content)}`;
  const there = new Set(now.map((record) => key(record as SavedDnsRecord)));
  if (now.length === before.length && before.every((record) => there.has(key(record)))) {
    return undefined;
  }
  return {
    create: [...before],
    remove: now.map(({ id, type, content }) => ({ id, type, content })),
  };
}

/**
 * Whether visitors may be at the cloud: after the switch, but also when a run was cut between the
 * change of the domain's records and its note, or when the user changed them without saying so.
 */
async function visitorsThere(side: CloudSide, old: DeployPlan): Promise<boolean> {
  const { base } = side;
  const { step, oldAppStoppedAt } = moveOf(base);
  if (step === "switched") return true;
  const { before, asked } = await readMoveRecord(side);
  const early = stepBefore(step, "migrated");
  // Neither OpsCrew nor the user had a record to change yet.
  if (early && before === undefined && asked !== true) return false;
  const { domain } = old.dns;
  try {
    const zone = await cloudZone(side);
    if (zone !== undefined) {
      return before !== undefined && (await recordsToBring(zone, before)) !== undefined;
    }
    // Without a domain the users may have been given the new address.
    if (domain === undefined) return !early && oldAppStoppedAt !== undefined;
    return (await whereLeads(side, domain)) !== "old";
  } catch (error) {
    const clean = await withoutAddresses(base);
    const reason = base.deps.redactor.redact(clean(reasonOf(error)));
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew couldn't read where ${domain ?? "the domain"} leads (${reason}), so it doesn't know whether visitors are on ${side.cloud} already. It changed and started nothing.`,
      { hint: `Run \`${ABORT_COMMAND}\` again in a few minutes.`, cause: error },
    );
  }
}

/**
 * A way back that didn't work: takes the abort's mark off, starts the app at the cloud again and gives
 * the error to throw. A cut in it is made good by the next run, which starts that app first.
 */
async function undoBack(move: CloudMove, error: unknown): Promise<OpsCrewError> {
  const { base, cloud } = move;
  const { deps } = base;
  const words = sideWords(moveOf(base).from.target, "old");
  const clean = await withoutAddresses(base);
  const cause = asOpsCrewError(error);
  const why = deps.redactor
    .redact(clean(cause.message))
    // It isn't, once the app at the cloud runs.
    .replace(" Your app is offline until it runs again.", "")
    .replace(/\.$/, "");
  const hint =
    cause.code === "APPROVAL_REFUSED"
      ? `Run \`${ABORT_COMMAND}\` again to go back, or \`${FINISH_COMMAND}\` to keep the app there.`
      : `Look at ${words}, then run \`${ABORT_COMMAND}\` again. If it is gone for good, \`${FINISH_COMMAND}\` keeps the app on ${cloud}.`;
  const { abort: _mark, ...rest } = moveOf(base);
  try {
    await saveMove(base, { ...rest, step: "switched" });
    await resumeCloud(move);
  } catch (again) {
    const reason = deps.redactor.redact(clean(reasonOf(again))).replace(/\.$/, "");
    return new OpsCrewError(
      cause.code,
      `${why}. The app on ${cloud} is still stopped too: OpsCrew couldn't start it again (${reason}). Your app is offline.`,
      { hint: `Run \`${RUN_COMMAND}\`: it starts the app on ${cloud} again first.`, cause: error },
    );
  }
  return new OpsCrewError(
    cause.code,
    `${why}. The app runs on ${cloud} again, with its data. Nothing was deleted.`,
    { hint, cause: error },
  );
}

/**
 * Whether a way back that fails leaves the visitors at the cloud: it is as it was when the first run
 * fails, and also in a later one while the old app hasn't served since.
 */
async function canUndo(move: CloudMove, brought: boolean): Promise<boolean> {
  const { step, abort, oldAppStoppedAt } = moveOf(move.base);
  const { filled, stopped } = await readMoveRecord(move);
  // Its data was taken out there.
  if (filled === false) return false;
  if (abort === undefined) return !stepBefore(step, "migrated") || stopped?.web === undefined;
  if (oldAppStoppedAt !== undefined) return true;
  if (move.plan.dns.domain === undefined) return true;
  return !brought && (await visitorsAt(move)).at === "cloud";
}

/**
 * With visitors at the cloud: asks once for the way back, stops the app there, starts the old one and
 * brings its records back. From the approval on the move counts as switched, so that a run that is
 * cut goes on here.
 */
async function goBack(move: CloudMove, old: DeployPlan): Promise<RetargetResult | undefined> {
  const { base, cloud } = move;
  const { deps } = base;
  const { domain } = old.dns;
  const app = old.app.name;
  const words = sideWords(old.target, "old");
  const zone = await cloudZone(move);
  const { before = [] } = await readMoveRecord(move);
  if (zone !== undefined && before.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This computer has no record of where ${domain} led before the switch, so OpsCrew can't point it back. Nothing was changed.`,
      { hint: `Run \`${ABORT_COMMAND}\` on the computer that switched it.` },
    );
  }
  const records = zone === undefined ? undefined : await recordsToBring(zone, before);
  // Asked once: from then on the old app may take writes again.
  const byHand = zone === undefined && domain !== undefined;
  const repeat = moveOf(base).abort !== undefined;
  const early = stepBefore(moveOf(base).step, "migrated");
  // An earlier way back stopped the app at the cloud, and may have been cut while it was undone.
  const halted = repeat || (await readMoveRecord(move)).stopped?.web !== undefined;
  const undoable = await canUndo(move, zone !== undefined && records === undefined);
  // Before anything stops: with the old side gone, both apps would be off.
  const cant = await whyOldCantStart(base);
  if (cant !== undefined) {
    const problem = `${upperFirst(cant)}, so the app can't go back there`;
    if (halted && undoable) {
      throw await undoBack(move, new OpsCrewError("COMMAND_FAILED", problem));
    }
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${problem}. Nothing was changed${halted || early ? "" : `; the app stays on ${cloud}`}.`,
      {
        hint: `Bring ${words} back, then run \`${ABORT_COMMAND}\` again.${halted || early ? "" : ` If it is gone for good, \`${FINISH_COMMAND}\` keeps the app on ${cloud}.`}`,
      },
    );
  }
  let approved: string | undefined;
  if (!repeat || records !== undefined) {
    const body = {
      action: "retarget-go-back",
      app,
      startedAt: moveOf(base).startedAt,
      ...(zone === undefined ? {} : { zoneId: zone.zoneId }),
      records: records ?? null,
    };
    const hash = sha256Hex(canonicalJson(body));
    const details = [
      `Going back to ${words}:`,
      `  1. Stop the app on ${cloud}.${lostByAbort(move)}`,
      `  2. Start the app on ${words}, with its data as it was before the switch.`,
      ...(records === undefined
        ? []
        : [
            `  3. In Cloudflare, in one step: ${records.create.map(({ type, name, content }) => `${type} ${name} → ${content}`).join(", ")}${records.remove.length === 0 ? "" : `, in the place of ${records.remove.map(({ type, content }) => `${type} → ${content}`).join(", ")}`}.`,
          ]),
      ...(byHand
        ? [
            `  3. You point ${domain} at ${words} again at your DNS provider. Visitors who still reach ${cloud} until then get an error.`,
          ]
        : []),
      `Plan hash (SHA-256): ${hash}`,
    ].join("\n");
    deps.reporter.info(details);
    if (!appliesNow(base, hash)) {
      const offline = `An earlier run began the way back: the app on ${cloud} may be stopped, and visitors who reach it get an error until this is done.`;
      return pendingStop(base, hash, ["--confirm", app], repeat ? [offline] : []);
    }
    const approval = await deps.approvals.request({
      kind: records === undefined ? "host-apply" : "cloudflare-apply",
      title: `Go back to ${words}`,
      details,
      planHash: hash,
      confirmPhrase: app,
    });
    if (!approval.approved) {
      if (halted && undoable) {
        throw await undoBack(
          move,
          new OpsCrewError("APPROVAL_REFUSED", "The way back was not approved."),
        );
      }
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The way back was not approved. Nothing was changed${halted || early ? "" : `; the app stays on ${cloud}`}.`,
        {
          hint: `Run \`${ABORT_COMMAND}\` again, or \`${early ? RUN_COMMAND : FINISH_COMMAND}\` to ${early ? "go on with the move" : "keep the app there"}.`,
        },
      );
    }
    approved = hash;
    await saveMove(base, { ...moveOf(base), step: "switched", abort: { step: "started" } });
  }
  let closed = false;
  try {
    await restCloud(move);
    closed = await restartOldApp(base, "", false);
    if (!closed && !(await oldAnswers(base))) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The app on ${words} didn't answer its health check within 3 minutes.${undoable ? "" : ` Nothing was deleted on ${cloud}, where the app is stopped.`}`,
        { hint: `Look at the app's logs there, then run \`${ABORT_COMMAND}\` again.` },
      );
    }
  } catch (error) {
    throw undoable ? await undoBack(move, error) : error;
  }
  if (approved !== undefined) {
    const hash = approved;
    if (zone !== undefined && records !== undefined) {
      await deps.approvals.assertApprovedCloudflarePlan(hash);
      const again = await recordsToBring(zone, before);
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
        target: hash,
        decision: "approved",
        detail: `zone ${zone.zoneId}: ${domain} leads to the old side again`,
      });
      deps.reporter.success(`${domain} leads to ${words} again.`);
    }
  }
  // From here on the old app serves: a push must not start the one there on the copied data.
  await clearLeft(move);
  return byHand ? awaitOldRecord(wayBack(move, domain, words, closed), domain) : undefined;
}

/** The user changes the domain's record on the way back: what OpsCrew looks at and says meanwhile. */
export interface WayBack {
  readonly base: MoveSession;
  /** Where the app is stopped now, in words. */
  readonly from: string;
  /** Where it runs again, in words. It answered there before, or is `closed`. */
  readonly to: string;
  /** Whether it is closed for maintenance there. */
  readonly closed: boolean;
  /** Where the domain leads from this computer: `hidden` when its addresses are neither side's. */
  readonly leads: () => Promise<"back" | "away" | "hidden" | "nowhere">;
  /** Whether OpsCrew knows the address that the domain has to lead to. */
  readonly known: boolean;
  /** The records that lead there, a line for each. */
  readonly records: readonly string[];
}

/** The way back to the old side of a move to a cloud. */
function wayBack(move: CloudMove, domain: string, words: string, closed: boolean): WayBack {
  const old = oldAddresses(move.base);
  const sides = { old: "back", cloud: "away", hidden: "hidden", nowhere: "nowhere" } as const;
  return {
    base: move.base,
    from: move.cloud,
    to: words,
    closed,
    known: old.length > 0,
    records: old.map((ip) => `  ${ip.includes(":") ? "AAAA" : "A"} ${domain} → ${ip}`),
    leads: async () => sides[await whereLeads(move, domain)],
  };
}

/**
 * The domain's addresses are neither side's, as behind a proxy: only the user can say that it leads
 * back. The old app answered on its own side before, or is `closed` for maintenance there.
 */
async function confirmBack(way: WayBack, domain: string): Promise<void> {
  const { base, closed, from: cloud, to: words } = way;
  const { deps } = base;
  const why = !way.known
    ? `OpsCrew doesn't know the public address of ${words}, so it can't check that ${domain} leads there.`
    : `The public addresses of ${domain} are neither those of ${words} nor those of ${cloud}, as behind a proxy, so OpsCrew can't check where it leads.`;
  const state = `The app runs on ${words} and is stopped on ${cloud}, where nothing was deleted.`;
  if (!deps.interactive) {
    throw new OpsCrewError("APPROVAL_REFUSED", `${why} Does it lead to ${words} again? ${state}`, {
      hint: `Point ${domain} at ${words} again at your DNS provider or proxy. Then run \`${ABORT_COMMAND}\` in a terminal: it asks you to confirm that by typing the domain.`,
    });
  }
  const { startedAt } = moveOf(base);
  const body = { action: "retarget-domain-back", app: base.plan.app.name, domain, startedAt };
  const planHash = sha256Hex(canonicalJson(body));
  const details = [
    why,
    `The app on ${words} ${closed ? "is closed for maintenance" : "answers"} there. OpsCrew could NOT check that ${domain} leads to it.`,
    `If you confirm, OpsCrew goes on to delete what the move made on ${cloud}, with a plan that you approve next. If ${domain} still leads to ${cloud} then, your visitors get an error.`,
    `Confirm only once you pointed ${domain} at ${words} again at your DNS provider or proxy, and your app opens there.`,
    `Hash (SHA-256): ${planHash}`,
  ].join("\n");
  deps.reporter.info(details);
  const approval = await deps.approvals.request({
    kind: "host-apply",
    title: `Confirm that ${domain} leads to ${words} again`,
    details,
    planHash,
    confirmPhrase: domain,
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `You didn't confirm that ${domain} leads to ${words} again. ${state}`,
      { hint: `Point it there, then run \`${ABORT_COMMAND}\` again.` },
    );
  }
  await auditMove(base, {
    kind: "phase",
    action: "domain confirmed by the user",
    target: planHash,
    decision: "approved",
    detail: `${domain} leads to the old side again as the user says; OpsCrew couldn't check it`,
  });
}

/** The user's own record leads back before the side that it leads to now is deleted. */
export async function awaitOldRecord(
  way: WayBack,
  domain: string,
): Promise<RetargetResult | undefined> {
  const { base, from: cloud, to: words } = way;
  const { services, deps } = base;
  let where = await way.leads();
  if (where === "back") return undefined;
  const lines = [`Point ${domain} at ${words} again at your DNS provider:`, ...way.records];
  if (deps.interactive) deps.reporter.info(lines.join("\n"));
  if (deps.interactive && where !== "hidden") {
    deps.reporter.step(`Waiting until ${domain} leads there (up to 10 minutes)`);
    const led = await pollUntil(
      async () => {
        const now = await way.leads();
        return now === "back" || now === "hidden" ? now : undefined;
      },
      { timeoutMs: 10 * 60_000, intervalMs: 15_000, ...waitsOf(services) },
    );
    if (led === "back") return undefined;
    where = led ?? where;
  }
  if (where === "hidden") {
    await confirmBack(way, domain);
    return undefined;
  }
  return {
    step: moveOf(base).step,
    done: false,
    next: [
      `The app runs on ${words} again, and is stopped on ${cloud}: visitors who reach ${cloud} get an error until your domain leads back.`,
      ...lines,
      `Then run \`${ABORT_COMMAND}\` again: it deletes what the move made on ${cloud}.`,
    ],
  };
}

/** The records' addresses in the old side's state, by the records' type. */
const IN_STATE = {
  A: "module.dns.cloudflare_dns_record.a[0]",
  AAAA: "module.dns.cloudflare_dns_record.aaaa[0]",
} as const;

/**
 * The records that lead to the old side again are new ones, and its state still names the ones
 * that the switch deleted: without this the next provision would make them a second time.
 */
async function adoptRecords(move: CloudMove): Promise<void> {
  const { base } = move;
  const { deps, engine, env, dir } = base;
  const zone = await cloudZone(move);
  const { before = [], inState } = await readMoveRecord(move);
  const [first] = before;
  if (zone === undefined || first === undefined) return;
  try {
    const name = normalizeHostName(first.name);
    const listed = await zone.client.listDnsRecords(zone.zoneId, { name });
    await reinit(base);
    const known = await engine.stateResources(tfstateFile(deps.paths), { env });
    // Noted first: a run that is cut between the two calls leaves the state without the record.
    const had = inState ?? known.filter((one) => one === IN_STATE.A || one === IN_STATE.AAAA);
    if (inState === undefined) await noteMove(move, { inState: had });
    for (const type of ["A", "AAAA"] as const) {
      const address = IN_STATE[type];
      const record = listed.find((one) => one.type === type);
      if (record === undefined || !had.includes(address)) continue;
      if (known.includes(address)) await engine.stateRemove(dir, [address], { env });
      await engine.importResource(dir, address, `${zone.zoneId}/${record.id}`, { env });
    }
  } catch (error) {
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew couldn't take the domain's records at Cloudflare into its infrastructure state again: ${reasonOf(error)}. If the next \`opscrew provision\` says that a record of ${first.name} already exists, delete that record in the Cloudflare dashboard and run it again right away.`,
      ),
    );
  }
}

/** The deploy workflow as it was before the move, when the move proposed another. */
async function oldWorkflow(
  move: CloudMove,
  path: string,
): Promise<{ paths: string[]; next: string[] }> {
  const { deps } = move.base;
  const { workflow } = await readMoveRecord(move);
  if (workflow === undefined) return { paths: [], next: [] };
  const file = join(deps.paths.root, path);
  if (workflow !== null) {
    if ((await readTextIfExists(file)) !== workflow) await writeFileAtomic(file, workflow);
    return { paths: [path], next: [] };
  }
  await rm(file, { force: true });
  return {
    paths: await filesInGit(deps, [path]),
    next: [
      `Your branch had no ${path} before the move. If the move's pull request is merged, delete that file: its deploys to ${move.cloud} fail now.`,
    ],
  };
}

async function abort(move: CloudMove, old: DeployPlan, sent: boolean): Promise<RetargetResult> {
  const { base, cloud } = move;
  const { deps } = base;
  const { root } = deps.paths;
  const words = sideWords(old.target, "old");
  if (sent) {
    const waits = await goBack(move, old);
    if (waits !== undefined) return waits;
    await adoptRecords(move);
  }
  if (moveOf(base).abort === undefined) {
    await saveMove(base, { ...moveOf(base), abort: { step: "started" } });
  }
  const moving = movingDir(old.infra.dir);
  let left: readonly string[] = [];
  if (await exists(stateIn(root, moving))) {
    deps.reporter.step(`Deleting what the move made on ${cloud}`);
    const gone = await destroyCloud(move, words);
    if ("stop" in gone) return gone.stop;
    left = gone.value;
  }
  await rm(join(root, moving), { recursive: true, force: true });
  const at = deps.clock.now().toISOString();
  const { running = [] } = moveOf(base).from;
  const known = new Set(old.approvals.map(({ planHash }) => planHash));
  const plan: DeployPlan = {
    ...old,
    approvals: [
      ...old.approvals,
      ...move.plan.approvals.filter(({ planHash }) => !known.has(planHash)),
    ],
    cost: abortedCost(old.cost, running, move.plan.cost, at),
    updatedAt: at,
  };
  const { unprotected } = await readMoveRecord(move);
  const protect =
    unprotected === true
      ? [
          `Run \`opscrew provision${await commandFlags(root, deps.paths.environment, deps.paths.app)}\`: it turns the delete protection of ${words} back on, which \`${FINISH_COMMAND}\` had lifted.`,
        ]
      : [];
  const workflow = await oldWorkflow(move, old.cicd.workflowPath);
  await restoreOldConnection(deps.paths, sidesOf(move, old));
  await writePlan(deps, deps.paths.files.plan, plan);
  await endMoveServers(deps, base.servers.from);
  await forgetMovingFiles(deps);
  await deps.state.markPhase("retarget", "skipped", `the move to ${cloud} was aborted`);
  await auditStep(base, "aborted", `the app stays on ${words}; nothing of it is left on ${cloud}`);
  await resumeCheck(deps, base.github, plan, { command: "opscrew provision", phase: "retarget" });
  // The old side is the plan's target again.
  const { record: _moved, ...session } = base;
  await reportAborted({ ...session, plan }, base.servers.from);
  const publish =
    workflow.paths.length === 0
      ? []
      : [
          `${await publishFiles(base, plan, [...workflow.paths, planFilePath(base)], "The move is aborted")} Until then pushes to ${plan.cicd.branch} may still try to deploy to ${cloud}, which fails.`,
        ];
  return { step: "aborted", done: true, next: [...publish, ...workflow.next, ...protect, ...left] };
}

/** `opscrew retarget --abort` of a move to a cloud: until `--finish`, also after the switch. */
export async function abortCloudMove(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: AbortRetargetOptions,
): Promise<RetargetResult> {
  refuseLost(options);
  return runPhase(deps, "retarget", async () => {
    const { side, old } = await recordedSide(deps, plan, { ...options, command: ABORT_COMMAND });
    if ((await readMoveRecord(side)).finishing === true) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `\`${FINISH_COMMAND}\` already began to remove the app from ${sideWords(old.target, "old")}, so the move can no longer be aborted.`,
        { hint: `Run \`${FINISH_COMMAND}\` to complete it.` },
      );
    }
    const { step, oldAppStoppedAt } = moveOf(side.base);
    const cloud = side.cloud;
    const sent = await visitorsThere(side, old);
    if (!sent) {
      // Users first: nothing else is needed to start the old app again before the switch.
      await clearInterrupted(side);
      if (step === "migrated" && oldAppStoppedAt !== undefined) {
        const cant = await whyOldCantStart(side.base);
        if (cant !== undefined) {
          throw new OpsCrewError(
            "COMMAND_FAILED",
            `${upperFirst(cant)}, so the app can't go back there. Nothing was changed: the app runs on ${cloud} with its data, and your visitors aren't sent there yet.`,
            { hint: goneHint(side) },
          );
        }
        await bringOldBack(side);
      }
    }
    if (!sent && moveOf(side.base).oldAppStoppedAt === undefined) {
      await removeLeftoverDumps(side.base, ["old"]);
    }
    const move = await openCloudMove(side, old, options, sent);
    const result = await abort(move, old, sent);
    warnUnusedApproval(move.base);
    return result;
  });
}
