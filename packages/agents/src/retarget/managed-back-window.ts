/**
 * The last steps of a move from AWS, Azure or Google Cloud to a server (feature 104, plan.md
 * decision 10): the maintenance window (`migrated`) and the switch. The app at the cloud serves until
 * the window, and starts again when anything in it fails, or when a run was cut in it.
 */
import { errorText, listText, OpsCrewError } from "@opscrew/core";
import { CAA_ISSUERS, caaIssuers, edgeProxy } from "@opscrew/iac-templates";
import { changeCheckPause } from "../check/pause";
import { withDeploysPaused } from "../move/deploys";
import { withCloudflareZone } from "../provision/render";
import { ADDRESS_TYPES, approveManagedDns, type ManagedDnsZone } from "../shared/managed-dns";
import { copyBucketFiles, copyDatabase, databaseOf, trialCopy } from "./managed-back-copy";
import { type BackMove, type BackSide, newWords, type OldDatabase } from "./managed-back-side";
import { stopTakes } from "./managed-back-stop";
import {
  backSides,
  bringCloudBack,
  clearLeft,
  isHalted,
  leftStopped,
  notBack,
  releaseBeside,
  resumeServer,
} from "./managed-back-turn";
import {
  noteVisitors,
  sentAlready,
  serverZone,
  visitorRecords,
  visitorsAt,
} from "./managed-back-where";
import { MOVE_RUNS } from "./managed-copy";
import { enabledBeside, reachCloud } from "./managed-rest";
import { type CloudRunOptions, noteMove, readMoveRecord } from "./managed-side";
import { bringBack, emptyCopy, isWhole, keepTo, readyToSwitch, takeCopy } from "./managed-turn";
import { auditMove, auditStep, moveOf, newServer, saveMove } from "./session";
import { moveSide } from "./sides";
import type { SideDocker } from "./sides/types";
import { appliesNow, pendingStop } from "./steps";
import {
  manualRecords,
  publicUrl,
  recordSwitched,
  requireVisitorsReach,
  settleSwitch,
} from "./switch";
import {
  ABORT_COMMAND,
  approveCommand,
  DEPLOY_RUN_MINUTES,
  FINISH_COMMAND,
  MAINTENANCE_WINDOW_TITLE,
  managedDns,
  RUN_COMMAND,
  untilSwitched,
} from "./texts";
import type { RetargetResult } from "./types";
import {
  asOpsCrewError,
  copiesData,
  imageForWindow,
  removeLeftoverDumps,
  startOnData,
  stepBefore,
  withoutAddresses,
} from "./window";

/** Said after a failure before the window: where the users are. */
const serves = ({ cloud }: Pick<BackSide, "cloud">) => `The app on ${cloud} still serves.`;

/** The authorities the server gets the domain's certificate from, where the zone has to name them. */
async function authorities({ base }: BackMove, zone: ManagedDnsZone): Promise<readonly string[]> {
  const { cloudflare, plan } = base;
  const { domain, proxied } = plan.dns;
  if (proxied || domain === undefined) return [];
  const named = caaIssuers(withCloudflareZone(plan, cloudflare));
  if (named.length > 0) return named;
  // At the zone's root they bind every name in it: only where the ones there keep the server's out.
  const there = await zone.client.listDnsRecords(zone.zoneId, { name: domain, type: "CAA" });
  const issuers = CAA_ISSUERS[edgeProxy(plan)];
  const lets = there.some(({ content }) =>
    issuers.includes(/^\d+\s+issue\s+"?([^";\s]*)/i.exec(content.trim())?.[1]?.toLowerCase() ?? ""),
  );
  return there.length === 0 || lets ? [] : issuers;
}

/** What the user approved, and the zone it is for; without one the DNS is elsewhere. */
interface ApprovedSwitch {
  readonly zone: ManagedDnsZone | undefined;
  readonly write: (() => Promise<void>) | undefined;
}
type Switch = { stop: RetargetResult } | ApprovedSwitch;

/** Asks for the plan of the domain's records in Cloudflare, before anything stops. */
async function approveRecords(move: BackMove, flags: string[]): Promise<Switch> {
  const { base } = move;
  const { deps, plan } = base;
  const zone = await serverZone(move);
  if (zone === undefined) return { zone, write: undefined };
  const { domain = "" } = plan.dns;
  const issuers = await authorities(move, zone);
  const request = {
    app: plan.app.name,
    records: [
      ...visitorRecords(move),
      ...issuers.map((content) => ({
        type: "CAA" as const,
        name: domain,
        content,
        purpose: "lets the new server get the domain's certificate",
      })),
    ],
    command: RUN_COMMAND,
    phase: "retarget" as const,
    takesOver: true,
  };
  if (!deps.interactive) {
    const { pendingHash } = await approveManagedDns(deps, zone, { ...request, planOnly: true });
    if (pendingHash === undefined) return { zone, write: undefined };
    if (!appliesNow(base, pendingHash)) return { stop: pendingStop(base, pendingHash, flags) };
  }
  const { write } = await approveManagedDns(deps, zone, { ...request, planOnly: false });
  return { zone, write };
}

/** Notes the domain's records as they are, for the way back, unless an earlier attempt wrote. */
async function noteRecordsBefore(move: BackMove, zone: ManagedDnsZone): Promise<void> {
  if (await sentAlready(move)) return;
  const names = [...new Set(visitorRecords(move).map(({ name }) => name))];
  const listed = await Promise.all(
    names.map((name) => zone.client.listDnsRecords(zone.zoneId, { name })),
  );
  const before = listed.flat().flatMap(({ type, name, content, proxied, comment }) =>
    ADDRESS_TYPES.has(type)
      ? [
          {
            type: type as "A" | "AAAA" | "CNAME",
            name,
            content,
            proxied: proxied === true,
            ...(comment ? { comment } : {}),
          },
        ]
      : [],
  );
  await noteMove(move, { before });
}

/**
 * Starts the app at the cloud again after `error` and gives the error to throw. Where the visitors
 * are, or may be, on the new server already, it starts nothing: the move stays where it is.
 */
async function backToCloud(move: BackMove, error: unknown, what: string): Promise<OpsCrewError> {
  const { base, cloud } = move;
  const words = newWords(move);
  const cause = asOpsCrewError(error);
  const clean = await withoutAddresses(base);
  const say = (text: string) => base.deps.redactor.redact(clean(text)).replace(/\.$/, "");
  const before = `${what}: ${say(cause.message)}. `;
  const stopped = moveOf(base).oldAppStoppedAt !== undefined;
  if (moveOf(base).step === "migrated") {
    const { domain } = base.plan.dns;
    const { at, error: look } = await noteVisitors(move);
    if (at !== "cloud") {
      const reason =
        look === undefined
          ? "from this computer its addresses are neither side's, as behind a proxy"
          : say(errorText(look));
      const where =
        at === "server"
          ? `${domain} leads to ${words} already.`
          : `It isn't known whether ${domain} leads to ${words} now (${reason}).`;
      const started = stopped
        ? `OpsCrew started and stopped nothing: the app on ${cloud} stays stopped, and the one on ${words} runs with its data.`
        : "The app runs on both sides.";
      const back =
        at === "server" || managedDns(base.plan)
          ? `\`${ABORT_COMMAND}\` goes back.`
          : `\`${ABORT_COMMAND}\` goes back; it asks you to type the domain where OpsCrew can't see that it leads there.`;
      return new OpsCrewError(cause.code, `${before}${where} ${started}`, {
        hint: `Run \`${RUN_COMMAND}\` again: it looks again and goes on from there. ${back}`,
        cause: error,
      });
    }
  }
  if (stopped) await bringCloudBack(move, before);
  return new OpsCrewError(cause.code, `${before}${serves(move)}`, {
    hint: `${cause.hint === undefined ? "" : `${cause.hint} `}\`${RUN_COMMAND}\` tries again, and \`${ABORT_COMMAND}\` undoes the move.`,
    cause: error,
  });
}

/** What runs in the window, with the app at the cloud stopped: any failure starts it again. */
async function copyInWindow(
  move: BackMove,
  ctx: { db: OldDatabase | undefined; docker: SideDocker; image: string; minutes: number },
): Promise<void> {
  const { base, cloud } = move;
  const { deps, github, plan, services } = base;
  const { db, docker, image, minutes } = ctx;
  const words = newWords(move);
  const sides = backSides(move);
  await withDeploysPaused(deps, github, plan, services, RUN_COMMAND, async () => {
    if ((await changeCheckPause(deps, github, plan, "retarget", "retarget")) === "refused") {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The scheduled check was not paused, so it would open an issue while the app is offline for the copy. Nothing was changed. ${serves(move)}`,
        {
          hint: `Run \`${RUN_COMMAND}\` again and approve the pause, or \`${ABORT_COMMAND}\` to undo the move.`,
        },
      );
    }
    await auditMove(base, {
      kind: "remote-exec",
      action: "maintenance window",
      target: cloud,
      decision: "approved",
      detail: `maintenance window started, about ${minutes} minutes`,
    });
    const copied = await takeCopy(sides, async () => {
      if (db === undefined) await sides.note({ copy: "loading" });
      else await copyDatabase(move, sides, db, docker, MOVE_RUNS.window);
      await copyBucketFiles(move, docker, `Nothing was switched to ${words}.`);
    });
    if (copied === undefined) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `OpsCrew couldn't read whether the app on ${cloud} stayed stopped while its data was copied, so the copy may miss what it wrote`,
        { hint: `Check that the app's server on ${cloud} answers.` },
      );
    }
    if (!copied) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The app on ${cloud} was started again while its data was copied, so the copy may miss what it wrote`,
        { hint: `Check who or what starts it there.` },
      );
    }
  });
  await releaseThere(move, image);
}

/** The end of the window: the app on the server takes over its whole copy of the data. */
async function releaseThere(move: BackMove, image: string): Promise<void> {
  const { base, cloud } = move;
  const words = newWords(move);
  const sides = backSides(move);
  await sides.note({ to: "may-run" });
  // With the deploys on again: this one runs the release command on the copied data, then starts the
  // app there on it.
  await startOnData(base, { fresh: moveSide(base, "new"), image });
  await sides.note({ copy: "released" });
  await noteMove(move, { halted: false });
  await saveMove(base, { ...moveOf(base), step: "migrated" });
  base.deps.reporter.success(
    `The app runs on ${words} with its data. The one on ${cloud} is stopped.`,
  );
  await auditStep(base, "migrated", `data copied to ${words}; the app on ${cloud} stays stopped`);
}

/**
 * Goes on with a window that was cut once its copy was whole, where the cloud can't run the app any
 * more: that copy is the app's data now.
 */
async function goOnWithCopy(
  move: BackMove,
  options: CloudRunOptions,
): Promise<RetargetResult | undefined> {
  const { base } = move;
  const { deps, github, plan, services } = base;
  const approved = await approveRecords(move, []);
  if ("stop" in approved) return whileOffline(move, approved.stop);
  try {
    const image = imageForWindow(base, await moveSide(base, "new").deployed?.(base));
    if (image === undefined) throw new Error("The new server has no deployed version.");
    // The cut window may have left them paused.
    await withDeploysPaused(deps, github, plan, services, RUN_COMMAND, async () => undefined);
    await releaseThere(move, image);
  } catch (error) {
    throw await backToCloud(move, error, "The maintenance window failed");
  }
  return sendVisitors(move, options, approved);
}

/** Step `migrated`: the trial copy, the maintenance window, and the switch right after it. */
export async function windowStep(
  move: BackMove,
  options: CloudRunOptions,
): Promise<RetargetResult | undefined> {
  const { base, cloud, old } = move;
  const { deps, plan } = base;
  const words = newWords(move);
  const fresh = moveSide(base, "new");
  const sides = backSides(move);
  const turn = await sides.read();
  if (isWhole(turn) && turn.from === "stopped") return goOnWithCopy(move, options);
  await requireVisitorsReach(base);
  const db = await databaseOf(move);
  if (db !== undefined) await trialCopy(move, sides);
  const docker = await fresh.docker(base);
  try {
    if (!copiesData(plan)) {
      // Its bucket at the cloud was empty when the move started; it may have files by now.
      await copyBucketFiles(move, docker, serves(move));
      await saveMove(base, { ...moveOf(base), step: "migrated" });
      await auditStep(base, "migrated", "the app has no data to copy");
      return undefined;
    }
    const image = imageForWindow(base, await fresh.deployed?.(base));
    if (image === undefined) throw new Error("The new server has no deployed version.");
    // A window that was cut left its copy, which the app there must not start on.
    await emptyCopy(sides);
    // Most of the files, while the app serves: the window copies what changed since.
    await copyBucketFiles(move, docker, serves(move));
    const { seconds = 0 } = await readMoveRecord(move);
    const minutes = Math.ceil(seconds / 60) + DEPLOY_RUN_MINUTES + 1;
    const { domain } = plan.dns;
    const byHand = !managedDns(plan);
    const after = byHand ? `, and stays offline ${untilSwitched(plan)}` : "";
    const bucket = plan.storage?.objectStorage !== undefined;
    const data = [
      ...(db === undefined ? [] : ["database"]),
      ...(bucket ? ["files that changed"] : []),
    ].join(" and the ");
    const takes = stopTakes(old);
    const beside = listText(enabledBeside(old));
    const more = [
      ...(takes === undefined ? [] : [takes]),
      ...(domain === undefined || (plan.dns.proxied && !byHand)
        ? []
        : [
            `HTTPS for ${domain} starts a short while after the switch: ${words} gets its certificate only once the domain leads there. Until then browsers show a warning or an error.`,
          ]),
    ];
    const approved = await approveRecords(move, ["--allow-downtime"]);
    if ("stop" in approved) return approved.stop;
    if (!deps.interactive && options.allowDowntime !== true) {
      const { approvePlanHash: hash } = options;
      const command =
        hash === undefined
          ? `${RUN_COMMAND} --allow-downtime`
          : approveCommand(RUN_COMMAND, hash, ["--allow-downtime"]);
      return {
        step: moveOf(base).step,
        done: false,
        ...(hash === undefined ? {} : { pendingPlanHash: hash }),
        next: [
          `The next step stops ${plan.app.name} on ${cloud} for about ${minutes} minutes while its ${data} are copied to ${words}${after}.`,
          ...more,
          `Run \`${command}\` when that is acceptable, or \`${ABORT_COMMAND}\` to undo the move.`,
        ],
      };
    }
    const approval = await deps.approvals.request({
      kind: "remote-exec",
      title: `${MAINTENANCE_WINDOW_TITLE} stop ${plan.app.name} on ${cloud} and copy its ${data} to ${words} (about ${minutes} minutes of downtime)`,
      details: [
        `1. Stop the app${beside === "" ? "" : ` and ${beside}`} on ${cloud}. Its data there is only read.`,
        `2. Copy its ${data} to ${words}.`,
        plan.app.releaseCommand === undefined
          ? `3. Start the app on ${words} and check it there.`
          : `3. Run the release command (app.releaseCommand) once on ${words}, on the copied data, then start the app there and check it. What that command takes on all the data comes on top of the minutes above.`,
        ...(beside === ""
          ? []
          : [
              `OpsCrew starts ${beside} on ${words} only after the switch. Until then nothing does their work, so for longer than the minutes above.`,
            ]),
        `If a step fails, the app on ${cloud} starts again with its data as it was.`,
        ...(byHand ? [`The app is offline for that long${after}.`] : []),
        ...more,
      ].join("\n"),
    });
    if (!approval.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The maintenance window was not approved. ${serves(move)}`,
        {
          hint: `Run \`${RUN_COMMAND}\` again when the downtime is acceptable (\`--allow-downtime\` in scripts), or \`${ABORT_COMMAND}\` to undo the move.`,
        },
      );
    }
    try {
      await copyInWindow(move, { db, docker, image, minutes });
    } catch (error) {
      if (moveOf(base).oldAppStoppedAt === undefined) throw error;
      throw await backToCloud(move, error, "The maintenance window failed");
    }
    return sendVisitors(move, options, approved);
  } finally {
    await docker.close();
  }
}

/** Step `switched`, on its own: a run that stopped between the window and the switch, or no data. */
export async function switchStep(
  move: BackMove,
  options: CloudRunOptions,
): Promise<RetargetResult | undefined> {
  let approved: Switch;
  try {
    await requireVisitorsReach(move.base);
    approved = await approveRecords(move, []);
  } catch (error) {
    throw await backToCloud(move, error, "The switch stopped");
  }
  if (!("stop" in approved)) return sendVisitors(move, options, approved);
  return moveOf(move.base).oldAppStoppedAt === undefined
    ? approved.stop
    : whileOffline(move, approved.stop);
}

/** `waits`, with the app at the cloud stopped and its data on the server. */
const whileOffline = (move: BackMove, waits: RetargetResult): RetargetResult => ({
  ...waits,
  next: [
    `Your app is offline until the switch: it is stopped on ${move.cloud}, and its data is on ${newWords(move)}.`,
    ...waits.next,
  ],
});

/** The user's own change of the records: asked in a terminal, `--dns-switched` in a script. */
async function switchedByHand(
  move: BackMove,
  options: CloudRunOptions,
): Promise<RetargetResult | undefined> {
  const { base, cloud } = move;
  const { deps, plan } = base;
  const words = newWords(move);
  // From here on the domain may lead to the server without a word to OpsCrew.
  await backSides(move).note({ visitors: "unsure", newest: "to" });
  if (options.dnsSwitched === true) {
    await auditMove(base, {
      kind: "approval",
      actor: "user",
      action: "dns-switched",
      target: words,
      decision: "approved",
      detail: `the user confirmed the switch to ${words} with --dns-switched`,
    });
    return undefined;
  }
  const lines = manualRecords(plan, newServer(base));
  const offline =
    moveOf(base).oldAppStoppedAt === undefined
      ? []
      : [`The app on ${cloud} is stopped, so your users are offline until then.`];
  if (!deps.interactive) {
    deps.reporter.info(lines.join("\n"));
    return {
      step: moveOf(base).step,
      done: false,
      next: [...offline, ...lines, `Then run \`${RUN_COMMAND} --dns-switched\`.`],
    };
  }
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Switch ${plan.app.name} to ${words}`,
    details: [...lines, "", ...offline, "Confirm once you made this change."].join("\n"),
  });
  if (approval.approved) return undefined;
  throw await backToCloud(
    move,
    new OpsCrewError("APPROVAL_REFUSED", "The switch was not confirmed."),
    "Nothing was switched",
  );
}

/** Sends the visitors to the new server and records it. */
async function sendVisitors(
  move: BackMove,
  options: CloudRunOptions,
  { write, zone }: ApprovedSwitch,
): Promise<RetargetResult | undefined> {
  const { base } = move;
  const sides = backSides(move);
  if (sides.data) {
    try {
      await readyToSwitch(sides);
    } catch (error) {
      throw await backToCloud(move, error, "The switch stopped");
    }
  }
  if (zone === undefined) {
    const waits = await switchedByHand(move, options);
    if (waits !== undefined) return waits;
  } else if (write !== undefined) {
    try {
      await noteRecordsBefore(move, zone);
      await sides.note({ visitors: "unsure", newest: "to" });
      await write();
    } catch (error) {
      if (!(await sentAlready(move).catch(() => false))) {
        throw await backToCloud(move, error, "The switch failed");
      }
    }
  }
  await sides.note({ visitors: "to", newest: "to" });
  await recordSwitched(base, { url: publicUrl(base.plan, newServer(base).ipv4) });
  return undefined;
}

/** What `--abort` loses after the switch, in one sentence. */
export const lostByAbort = (side: BackSide): string =>
  copiesData(side.base.plan) ? ` What the app wrote on ${newWords(side)} is lost with that.` : "";

/**
 * After the switch: stops unless the app answers at its domain from the new server, then stops an app
 * at the cloud that still runs (one with no data to copy), and starts the workers and cron that waited
 * for both. Asked again before `--finish`.
 */
export async function requireServed(move: BackMove): Promise<string> {
  const { base, cloud } = move;
  // A way back that was undone halfway left it stopped.
  await resumeServer(move);
  const sides = backSides(move);
  const beside = (await readMoveRecord(move)).waiting === true;
  let asked = false;
  let kept = false;
  const site = await settleSwitch(
    base,
    ({ problem, hint }) =>
      new OpsCrewError(
        "COMMAND_FAILED",
        `The switch to ${newWords(move)} is recorded, but it does not serve the app yet: ${problem}. The app's side on ${cloud} is kept.${beside ? ` Until it is, OpsCrew doesn't start ${listText(enabledBeside(base.plan))} there.` : ""}`,
        { hint: `${hint} \`${ABORT_COMMAND}\` goes back.${lostByAbort(move)}` },
      ),
    async () => {
      asked = true;
      await keepTo(sides);
      kept = true;
    },
  );
  // It said so where the app there couldn't be stopped.
  if (asked && !kept && !beside) return site;
  try {
    if (!kept) await keepTo(sides);
  } catch (error) {
    if (sides.data) throw error;
    const clean = await withoutAddresses(base);
    const why = base.deps.redactor.redact(clean(errorText(error))).replace(/\.$/, "");
    if (beside) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `OpsCrew couldn't stop the app on ${cloud} (${why}), so it didn't start ${listText(enabledBeside(base.plan))} on ${newWords(move)}: they would run twice.`,
        { hint: `${reachCloud(cloud)}, then run \`${base.command}\` again.` },
      );
    }
    base.deps.reporter.warn(
      `OpsCrew couldn't stop the app on ${cloud} (${why}). It keeps running until \`${FINISH_COMMAND}\` removes it.`,
    );
  }
  await releaseBeside(move);
  return site;
}

/** The end of `opscrew retarget`: the app is served from the new server. */
export async function settle(move: BackMove): Promise<RetargetResult> {
  const { base, cloud, old } = move;
  const site = await requireServed(move);
  base.deps.reporter.success(`${old.app.name} now runs on ${newWords(move)} at ${site}.`);
  const data = copiesData(base.plan) ? " with its data there" : "";
  return {
    step: "switched",
    done: true,
    next: [
      `Check your app at ${site}.`,
      `When you are happy with it, run \`${FINISH_COMMAND}\` to delete the app's infrastructure on ${cloud}${data} (it is billed until then).`,
      `Until then \`${ABORT_COMMAND}\` brings the app on ${cloud} back.${lostByAbort(move)}`,
    ],
  };
}

/**
 * Before a run goes on: one app runs again. A window that was cut left the one at the cloud stopped,
 * so it starts first. Where it can't, and the copy is whole, the move goes on to the server with
 * that. After the window it is the app there that a way back which was cut left stopped.
 */
export async function clearInterrupted(side: BackSide): Promise<void> {
  const { base, cloud } = side;
  const { oldAppStoppedAt, step } = moveOf(base);
  if (!stepBefore(step, "migrated")) return resumeServer(side);
  if (!(await leftStopped(side))) return;
  if (oldAppStoppedAt !== undefined) {
    base.deps.reporter.warn(
      `An earlier run stopped in the maintenance window. OpsCrew starts the app on ${cloud} again first; the window is repeated with a fresh copy.`,
    );
  }
  const halted = await isHalted(side);
  const brought = await bringBack(backSides(side));
  if (brought.at === "from") {
    await clearLeft(side);
    await removeLeftoverDumps(base, ["new"]);
    return;
  }
  const why = await notBack(side, brought, { halted });
  if (brought.at === "nowhere") throw why;
  base.deps.reporter.warn(
    `${why.message} The move goes on to ${newWords(side)} with the copy it has, which is whole.`,
  );
}

/**
 * Before a window begins again: the user may have changed the domain's record since the last one. Where
 * visitors are on the server, on an app that runs, the new copy would replace what they wrote there.
 */
export async function requireNobodyThere(side: BackSide): Promise<void> {
  const { base, cloud } = side;
  if (!stepBefore(moveOf(base).step, "migrated")) return;
  // Also where OpsCrew stopped the app there: someone may have started it again.
  if ((await backSides(side).read()).visitors === "from") return;
  if ((await visitorsAt(side)).at !== "server") return;
  const { domain } = base.plan.dns;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${domain} leads to ${newWords(side)} already, but the last maintenance window didn't end, so the data has to be copied again. That would replace what visitors wrote there. Nothing was changed.`,
    {
      hint: `Point ${domain} at ${cloud} again at your DNS provider, then run \`${RUN_COMMAND}\` again. \`${ABORT_COMMAND}\` undoes the move and asks first.`,
    },
  );
}
