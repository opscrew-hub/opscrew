/**
 * The last steps of a move from AWS, Azure or Google Cloud to a server (feature 104, plan.md
 * decision 10): the maintenance window (`migrated`) and the switch. The app at the cloud serves until
 * the window, and starts again when anything in it fails, or when a run was cut in it.
 */
import { errorText, OpsCrewError } from "@opscrew/core";
import { CAA_ISSUERS, caaIssuers, edgeProxy } from "@opscrew/iac-templates";
import { changeCheckPause } from "../check/pause";
import { withDeploysPaused } from "../move/deploys";
import { managedCloudflareZone } from "../provision/managed-dns";
import { withCloudflareZone } from "../provision/render";
import {
  ADDRESS_TYPES,
  approveManagedDns,
  type ManagedDnsRecord,
  type ManagedDnsZone,
  zoneHolds,
} from "../shared/managed-dns";
import {
  clearServer,
  copyBucketFiles,
  copyDatabase,
  databaseOf,
  forgetCopied,
  trialCopy,
} from "./managed-back-copy";
import type { BackMove, BackSide, OldDatabase } from "./managed-back-side";
import { startOld, stopOld, stopTakes } from "./managed-back-stop";
import { MOVE_RUNS } from "./managed-copy";
import { type CloudRunOptions, noteMove, readMoveRecord } from "./managed-side";
import type { MoveServers } from "./servers";
import { auditMove, auditStep, moveOf, newServer, saveMove } from "./session";
import { moveSide, sideWords } from "./sides";
import type { SideDocker } from "./sides/types";
import { appliesNow, pendingStop } from "./steps";
import {
  manualRecords,
  publicUrl,
  recordSwitched,
  requireVisitorsReach,
  settleSwitch,
  sideAaaa,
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
  holdNewApp,
  imageForWindow,
  quietly,
  removeLeftoverDumps,
  startOnData,
  stepBefore,
  withoutAddresses,
} from "./window";

export const newWords = ({ base }: Pick<BackSide, "base">) => sideWords(base.plan.target, "new");

/** Said after a failure before the window: where the users are. */
const serves = ({ cloud }: Pick<BackSide, "cloud">) => `The app on ${cloud} still serves.`;

/** The app's Cloudflare zone; `undefined` with the DNS elsewhere. */
export const serverZone = ({
  base,
  fresh,
}: Pick<BackSide, "base" | "fresh">): Promise<ManagedDnsZone | undefined> =>
  managedCloudflareZone(fresh, base.plan, base.services);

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

/** The records that lead the domain to the new server, as its design has them. */
export function visitorRecords(
  { base }: Pick<BackSide, "base">,
  { ipv4, ipv6 }: NonNullable<MoveServers["next"]> = newServer(base),
): ManagedDnsRecord[] {
  const { plan } = base;
  const { domain, proxied, www } = plan.dns;
  if (domain === undefined) return [];
  const at = { name: domain, proxied, purpose: `leads visitors to ${newWords({ base })}` };
  return [
    { ...at, type: "A", content: ipv4 },
    ...(ipv6 !== undefined && sideAaaa(base, "new")
      ? [{ ...at, type: "AAAA" as const, content: ipv6 }]
      : []),
    ...(www ? [{ ...at, type: "CNAME" as const, name: `www.${domain}`, content: domain }] : []),
  ];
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

/**
 * Whether the domain's records at Cloudflare send visitors to the new server: a write whose answer
 * was lost may have reached it. Before a first attempt none was written.
 */
export async function sentAlready(move: BackSide): Promise<boolean> {
  if ((await readMoveRecord(move)).before === undefined) return false;
  const zone = await serverZone(move);
  if (zone === undefined) return false;
  const held = await Promise.all(visitorRecords(move).map((record) => zoneHolds(zone, record)));
  return held.every(Boolean);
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
 * Starts the app at the cloud again when the move stopped it. `before` says what happened until now.
 * @throws OpsCrewError when it doesn't start: the app is offline then, and the next run tries first.
 */
export async function startAgain(side: BackSide, before = ""): Promise<void> {
  const { base, cloud, old } = side;
  if (moveOf(base).oldAppStoppedAt === undefined) return;
  // Once it writes again the copy is stale, whatever happens to this run.
  if (moveOf(base).step === "migrated") {
    await saveMove(base, { ...moveOf(base), step: "deployed" });
  }
  await holdNewApp(base);
  // The app on the server may have written to its bucket. After the switch no window copies again.
  if (moveOf(base).step !== "switched") await forgetCopied(side);
  try {
    await startOld(side);
  } catch (error) {
    const { code, hint, message } = asOpsCrewError(error);
    const why = base.deps.redactor.redact(message).replace(/\.$/, "");
    throw new OpsCrewError(
      code,
      `${before}OpsCrew could not start the app on ${cloud} again, so your app is offline: ${why}.`,
      {
        hint: `${hint === undefined ? "" : `${hint} `}Run \`${RUN_COMMAND}\` or \`${ABORT_COMMAND}\` again: each starts ${old.app.name} there first, as it was.`,
        cause: error,
      },
    );
  }
  const { oldAppStoppedAt: _started, ...rest } = moveOf(base);
  await saveMove(base, rest);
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
  const say = (text: string) => base.deps.redactor.redact(clean(text));
  const before = `${what}: ${say(cause.message)} `;
  if (moveOf(base).step === "migrated") {
    const domain = base.plan.dns.domain ?? "the domain";
    const started =
      moveOf(base).oldAppStoppedAt === undefined
        ? "The app runs on both sides."
        : `OpsCrew started nothing: the app on ${cloud} stays stopped, and the one on ${words} runs with its data.`;
    const hint = `Run \`${RUN_COMMAND}\` again: it looks again and goes on from there. \`${ABORT_COMMAND}\` goes back.`;
    let sent: string | undefined;
    try {
      if (await sentAlready(move)) sent = `${domain} leads to ${words} already.`;
    } catch (look) {
      sent = `It isn't known whether ${domain} leads to ${words} now, since Cloudflare didn't say it either (${say(errorText(look)).replace(/\.$/, "")}).`;
    }
    if (sent !== undefined) {
      return new OpsCrewError(cause.code, `${before}${sent} ${started}`, { hint, cause: error });
    }
  }
  await startAgain(move, before);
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
    await saveMove(base, { ...moveOf(base), oldAppStoppedAt: deps.clock.now().toISOString() });
    await auditMove(base, {
      kind: "remote-exec",
      action: "maintenance window",
      target: cloud,
      decision: "approved",
      detail: `maintenance window started, about ${minutes} minutes`,
    });
    await stopOld(move);
    if (db !== undefined) await copyDatabase(move, db, docker, MOVE_RUNS.window);
    await copyBucketFiles(move, docker, `Nothing was switched to ${words}.`);
  });
  // With the deploys on again: this one runs the release command on the copied data, then starts the
  // app there on it.
  await startOnData(base, { fresh: moveSide(base, "new"), image });
  await saveMove(base, { ...moveOf(base), step: "migrated" });
  deps.reporter.success(`The app runs on ${words} with its data. The one on ${cloud} is stopped.`);
  await auditStep(base, "migrated", `data copied to ${words}; the app on ${cloud} stays stopped`);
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
  await requireVisitorsReach(base);
  const db = await databaseOf(move);
  if (db !== undefined) await trialCopy(move);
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
    await clearServer(move, docker);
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
        `1. Stop the app and its workers on ${cloud}. Its data there is only read.`,
        `2. Copy its ${data} to ${words}.`,
        plan.app.releaseCommand === undefined
          ? `3. Start the app on ${words} and check it there.`
          : `3. Run the release command (app.releaseCommand) once on ${words}, on the copied data, then start the app there and check it. What that command takes on all the data comes on top of the minutes above.`,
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
      // Users first; the copy on the server goes after it.
      const failed = await backToCloud(move, error, "The maintenance window failed");
      const clean = await withoutAddresses(base);
      await quietly(base, clean, `take the copied data out of the database on ${words}`, () =>
        clearServer(move, docker),
      );
      throw failed;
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
  if (moveOf(move.base).oldAppStoppedAt === undefined) return approved.stop;
  return {
    ...approved.stop,
    next: [
      `Your app is offline until the switch: it is stopped on ${move.cloud}, and its data is on ${newWords(move)}.`,
      ...approved.stop.next,
    ],
  };
}

/** The user's own change of the records: asked in a terminal, `--dns-switched` in a script. */
async function switchedByHand(
  move: BackMove,
  options: CloudRunOptions,
): Promise<RetargetResult | undefined> {
  const { base, cloud } = move;
  const { deps, plan } = base;
  const words = newWords(move);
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
  if (zone === undefined) {
    const waits = await switchedByHand(move, options);
    if (waits !== undefined) return waits;
  } else if (write !== undefined) {
    try {
      await noteRecordsBefore(move, zone);
      await write();
    } catch (error) {
      if (!(await sentAlready(move).catch(() => false))) {
        throw await backToCloud(move, error, "The switch failed");
      }
    }
  }
  await recordSwitched(base, { url: publicUrl(base.plan, newServer(base).ipv4) });
  return undefined;
}

/** What `--abort` loses after the switch, in one sentence. */
export const lostByAbort = (side: BackSide): string =>
  copiesData(side.base.plan) ? ` What the app wrote on ${newWords(side)} is lost with that.` : "";

/**
 * After the switch: stops unless the app answers at its domain from the new server, then stops an app
 * at the cloud that still runs (one with no data to copy). Asked again before `--finish`.
 */
export function requireServed(move: BackMove): Promise<string> {
  const { base, cloud } = move;
  return settleSwitch(
    base,
    ({ problem, hint }) =>
      new OpsCrewError(
        "COMMAND_FAILED",
        `The switch to ${newWords(move)} is recorded, but it does not serve the app yet: ${problem}. The app's side on ${cloud} is kept.`,
        { hint: `${hint} \`${ABORT_COMMAND}\` goes back.${lostByAbort(move)}` },
      ),
    () => stopOld(move),
  );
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
 * Before a run goes on: a window that was cut left the app at the cloud stopped, so it starts again
 * first. The copy on the server goes when the window begins again, or with the server.
 */
export async function clearInterrupted(side: BackSide): Promise<void> {
  const { base, cloud } = side;
  const { oldAppStoppedAt, step } = moveOf(base);
  if (oldAppStoppedAt === undefined || !stepBefore(step, "migrated")) return;
  base.deps.reporter.warn(
    `An earlier run stopped in the maintenance window. OpsCrew starts the app on ${cloud} again first; the window is repeated with a fresh copy.`,
  );
  await startAgain(side);
  await removeLeftoverDumps(base, ["new"]);
}
