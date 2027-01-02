import { lookup } from "node:dns/promises";
import type { ApprovalRecord, FetchLike, ResourceChange } from "@opscrew/contracts";
import { OpsCrewError, upperFirst } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  behindAccess,
  EDGE_PROXIES,
  edgeProxy,
  isOpenAnswer,
  moveAaaaRecord,
  portainerStackName,
  thirdPartyEdgeId,
  usesOriginMtls,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  isCloudProvider,
  isManagedCloudProvider,
  requireWebProcess,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { DNSSRV_CUTOVER_TTL, DNSSRV_STANDARD_TTL } from "../dnssrv/client";
import { commandFlags } from "../environments/choice";
import { deployedUrl } from "../provision/dnssrv-edge";
import { pollUntil, recordServerAddress, type ServerAddress, sameIp } from "../shared";
import { behindLogin, discard, visit } from "../shared/access";
import { codeOf, hintOf, reasonOf } from "../shared/errors";
import { letsIn, movedSiteLines, siteWebPorts } from "../shares/web-ports";
import { ClosedOldSide, requireOldSideOpen, stillClosed } from "./closed";
import { newSideGoneToo, noteWholeCopy } from "./copied";
import {
  dnssrvMove,
  lowerDnssrvTtl,
  previewDnssrvSwitch,
  switchDnssrvRecords,
  TTL_DRAIN_MS,
} from "./dnssrv";
import {
  checkNewOrigin,
  edgeApiStep,
  edgeMove,
  edgeOriginAt,
  edgeSwitchedNote,
  proveEdge,
  recordEdgeOrigin,
  requireEdgeValues,
  startOldByHand,
  type Unsettled,
} from "./edge";
import { edgeSwitchChange } from "./edge-plan";
import { giveUpCommand, needsOldSide } from "./gave-up";
import { oldSideTarget } from "./layouts";
import { asksOldSide, isLostMove, rotationText, slotLines } from "./lost";
import { balancerServes } from "./lost-balancer";
import { awaitBalanced, deployCopies } from "./lost-balancer-steps";
import { LOST_FLAG } from "./lost-refusals";
import { restoreLost } from "./lost-restore";
import { pointMonitoringAfterWindow } from "./network";
import {
  applyInfraPlan,
  type InfraPlanInput,
  planBounded,
  prepareInfraPlan,
  quietly,
} from "./plans";
import { oldServer } from "./servers";
import {
  auditMove,
  auditStep,
  type MoveSession,
  moveOf,
  newServer,
  recordAdopted,
  saveMove,
  useLayout,
  waitsOf,
  withApply,
} from "./session";
import { moveSide, placeWords, sideWords } from "./sides";
import { appliesNow, pendingStop } from "./steps";
import {
  AAAA_RECORD,
  ABORT_COMMAND,
  edgeName,
  FINISH_COMMAND,
  managedDns,
  RUN_COMMAND,
  rootSwitches,
  untilSwitched,
} from "./texts";
import type { RetargetOptions, RetargetResult } from "./types";
import { asOpsCrewError, copiesData, maintenanceWindow, restartOldApp } from "./window";

const URL_WAIT_MS = 5 * 60_000;
const URL_INTERVAL_MS = 10_000;

/** Where the app answers after the switch: its domain, else the new side's address. */
export function publicUrl(plan: DeployPlan, ipv4: string): string {
  return plan.dns.domain !== undefined ? `https://${plan.dns.domain}` : `http://${ipv4}`;
}

/**
 * True for an in-place `update` of a record under `module.dns.`. A record the plan adopts with an
 * `import` block (a Portainer old side's, still the user's) is updated in place too.
 */
const dnsUpdate = (change: ResourceChange): boolean =>
  change.address.startsWith("module.dns.") && change.action === "update";

/**
 * What a DNS switch or restore plan may change when the records go from one side to the other
 * (`from`, `to`: whether the records have the AAAA record on that side, {@link sideAaaa}): the
 * records' in-place updates, plus what a change of address family needs, the AAAA record's delete
 * when only `from` has it or its create when only `to` has. Nothing else: no other create, delete
 * or replacement, nothing outside DNS, no moves but the records' one-time rename to their count's
 * index, which `planBounded` lets through.
 */
export function dnsSwitchChange(from: boolean, to: boolean): (change: ResourceChange) => boolean {
  const family = familyChange(from, to);
  return (change) =>
    dnsUpdate(change) || (change.address === AAAA_RECORD && change.action === family);
}

/** What happens to the AAAA record between two sides; undefined when both or neither have it. */
const familyChange = (from: boolean, to: boolean): "create" | "delete" | undefined =>
  from === to ? undefined : from ? "delete" : "create";

/**
 * Whether the app's AAAA record exists while its DNS records point at the `which` side of the move
 * (`moveAaaaRecord`), from the address OpsCrew recorded of that side: the layouts' address
 * variables come from the same record.
 */
export function sideAaaa(
  session: Pick<MoveSession, "plan" | "servers">,
  which: "old" | "new",
): boolean {
  const side = which === "new" ? session.plan.target : oldSideTarget(moveOf(session));
  const address = which === "new" ? session.servers.next : session.servers.from;
  // A third-party provider's record exists when the server has the address; an edge has none of it.
  if (thirdPartyEdgeId(session.plan) !== undefined) {
    return !edgeMove(session.plan) && address?.ipv6 !== undefined;
  }
  return moveAaaaRecord(session.plan, side, address?.ipv6 !== undefined);
}

/** The lead of a DNS plan's stop: the `what` plan would do more than update the records. */
export const dnsOnlyLead = (what: string, updates = "the DNS records"): string =>
  `The ${what} plan would do more than update ${updates} in place, so OpsCrew stopped. Nothing was changed.`;

/**
 * A DNS plan that points the records at the `to` side of the move (the switch: `new`; an abort's
 * restore: `old`): its check, {@link dnsSwitchChange} (at a third-party provider
 * {@link edgeSwitchChange}) between both sides' {@link sideAaaa}
 * (stopping with the `what` plan's lead and `hint`), and the approval note when it creates or
 * deletes the AAAA record.
 */
export function dnsSwitchPlan(
  session: Pick<MoveSession, "plan" | "servers">,
  to: "old" | "new",
  what: string,
  hint: string,
): Pick<InfraPlanInput, "check"> & { notes: string[] } {
  const from = sideAaaa(session, to === "new" ? "old" : "new");
  const next = sideAaaa(session, to);
  const target = to === "new" ? session.plan.target : moveOf(session).from.target;
  const where = sideWords(target, to);
  const domain = session.plan.dns.domain;
  const behind = edgeMove(session.plan);
  const note = next
    ? `The AAAA record of ${domain} is created: ${where} is reached on IPv6 too.`
    : `The AAAA record of ${domain} is deleted: ${where} is reached on IPv4 only.`;
  return {
    check: planBounded({
      lead: behind
        ? dnsOnlyLead(what, `${edgeName(session.plan)}'s origin server`)
        : dnsOnlyLead(what),
      change:
        thirdPartyEdgeId(session.plan) === undefined
          ? dnsSwitchChange(from, next)
          : edgeSwitchChange(behind ? "origin" : "records", familyChange(from, next)),
      hint,
    }),
    notes: from === next ? [] : [note],
  };
}

/**
 * A failed (or refused) switch: the app on the old side runs again (when OpsCrew stopped it) and
 * the move goes back to `deployed`, so users are served while the cause is fixed. Returns the
 * error to throw.
 */
async function rollBackSwitch(session: MoveSession, cause: unknown): Promise<OpsCrewError> {
  const { plan } = session;
  const refused = cause instanceof OpsCrewError && cause.code === "APPROVAL_REFUSED";
  const what = refused ? "The switch was not approved" : `The switch failed: ${reasonOf(cause)}`;
  const copied = moveOf(session).step === "migrated";
  await auditMove(session, {
    kind: "phase",
    action: "retarget switch",
    decision: "refused",
    detail: refused ? "switch not approved" : `switch failed: ${reasonOf(cause)}`,
  });
  // Back before the window first: even if the old app cannot be started now, the next run starts
  // it (an open window before `migrated`) and copies the data again before switching.
  // The old side of a lost server's move (105) has no app to start again: users wait for the next run.
  // Neither has one that died later: with the data on the new side, the next run only switches.
  if (isLostMove(session) || session.gaveUp !== undefined) {
    const hint = hintOf(cause).trim();
    const goneToo = copied && !isLostMove(session) ? ` ${await goneTooHint(session)}` : "";
    return new OpsCrewError(
      codeOf(cause),
      `${what}. Your app stays offline until it goes through.`,
      {
        hint: `${hint === "" || /[.!?]$/.test(hint) ? hint : `${hint}.`} When you are ready, run \`${session.command}\` again.${goneToo}`.trim(),
      },
    );
  }
  const { oldAppStoppedAt } = moveOf(session);
  // That copy stays whole until the old app runs: noted first, in case that app never starts.
  if (copied && oldAppStoppedAt !== undefined) await noteWholeCopy(session.deps, oldAppStoppedAt);
  await saveMove(session, { ...moveOf(session), step: "deployed" });
  await auditStep(session, "deployed", "back to the step before the maintenance window");
  let closed: boolean;
  try {
    closed = await needsOldSide(session, () => restartOldApp(session, `${what}, and `));
  } catch (error) {
    return asOpsCrewError(error);
  }
  const again = copied
    ? `run \`${RUN_COMMAND}\` again (it repeats the maintenance window)`
    : `run \`${RUN_COMMAND}\` again`;
  // A failed apply may have updated some records before it stopped; they point at the new side,
  // whose web server is stopped. Continuing completes the switch; aborting points them back first.
  // A closed app's refusal (107) comes before the first record, or once all of them point there.
  const partly =
    cause instanceof ClosedOldSide
      ? cause.sent
        ? ` ${sentAlready(session)}`
        : ""
      : edgeMove(plan)
        ? await edgePartly(session)
        : !refused && (rootSwitches(plan) || dnssrvMove(plan))
          ? ` Some DNS records of ${dnsHosts(plan).join(" and ")} may already point at ${sideWords(plan.target, "new")}, where the web server is stopped, so some visitors may get errors until you continue or abort: \`${RUN_COMMAND}\` completes the switch, \`${ABORT_COMMAND}\` points them back first.`
          : "";
  // The cause's hint (the command that approves the switch) ends as a sentence of its own.
  const earlier = hintOf(cause).trim();
  const before = earlier === "" || /[.!?]$/.test(earlier) ? earlier : `${earlier}.`;
  return new OpsCrewError(
    codeOf(cause),
    `${what}. ${closed ? await stillClosed(session) : `The app on ${sideWords(moveOf(session).from.target, "old")} runs again`}, and the move went back to the step before the maintenance window.${partly}`,
    {
      hint: `${before === "" ? "" : `${before} `}When you are ready, ${again}, or \`${ABORT_COMMAND}\` to undo the move.`,
    },
  );
}

/** What a failed switch adds when the edge may send visitors to the new side already (#607). */
async function edgePartly(session: MoveSession): Promise<string> {
  const at = await edgeOriginAt(session);
  if (at !== "switching" && at !== "new") return "";
  const { plan } = session;
  return ` ${edgeName(plan)} may already send visitors to ${sideWords(plan.target, "new")}, where the web server is stopped, so visitors may get errors until you continue or abort: \`${RUN_COMMAND}\` completes the switch, \`${ABORT_COMMAND}\` points it back first.`;
}

/**
 * What a refusal for a closed app adds once visitors are sent to the new side: opening the app on the
 * old side isn't enough for them.
 */
function sentAlready({ plan }: MoveSession): string {
  const fresh = sideWords(plan.target, "new");
  const errors =
    "where the web server is stopped, so visitors get errors, also once the app is open again, until the move goes on or is undone";
  const goOn = `\`${RUN_COMMAND}\` completes the switch`;
  if (edgeMove(plan)) {
    return `${edgeName(plan)} already sends visitors to ${fresh}, ${errors}: ${goOn}, \`${ABORT_COMMAND}\` points it back first.`;
  }
  if (rootSwitches(plan) || dnssrvMove(plan)) {
    return `The DNS records of ${dnsHosts(plan).join(" and ")} already point at ${fresh}, ${errors}: ${goOn}, \`${ABORT_COMMAND}\` points them back first.`;
  }
  const old = sideWords(moveOf({ plan }).from.target, "old");
  return `You confirmed that visitors go to ${fresh}, ${errors}: ${goOn}; to undo the move instead, point the records back at ${old} yourself and run \`${ABORT_COMMAND}\`.`;
}

/** The way out of a move that goes on from the whole copy when the new side is gone as well. */
async function goneTooHint(session: MoveSession): Promise<string> {
  const { root, environment, app } = session.deps.paths;
  return newSideGoneToo(
    sideWords(session.plan.target, "new"),
    await commandFlags(root, environment, app),
  );
}

/** Where the user sees the records, in words. */
const recordsPlace = (plan: DeployPlan): string =>
  managedDns(plan) ? "the Cloudflare dashboard (DNS → Records)" : `${edgeName(plan)}'s dashboard`;

/** The hostnames the DNS records serve. */
function dnsHosts(plan: DeployPlan): string[] {
  const domain = plan.dns.domain;
  if (domain === undefined) return [];
  return plan.dns.www ? [domain, `www.${domain}`] : [domain];
}

/**
 * Records the switch: the new side receives the traffic (its address in OpsCrew's local state
 * first, then the domain URL in `deployment`) and the step is `switched` (abort is over).
 */
export async function recordSwitched(
  session: MoveSession,
  input: { url: string; applied?: { planHash: string; approval?: ApprovalRecord } },
): Promise<void> {
  const { deps } = session;
  const move = moveOf(session);
  await recordServerAddress(deps.paths, newServer(session));
  const at = deps.clock.now().toISOString();
  const recorded = input.applied
    ? withApply(session.plan, input.applied, at)
    : { approvals: session.plan.approvals, deployment: session.plan.deployment };
  const { url: _previous, ...deployment } = recorded.deployment;
  // Without a domain the URL is the new side's IP address, which is never committed.
  const url = await deployedUrl(deps, session.plan, input.url);
  await saveMove(
    session,
    { ...move, step: "switched" },
    {
      approvals: recorded.approvals,
      deployment: { ...deployment, ...(url !== undefined ? { url } : {}) },
    },
  );
  await auditStep(session, "switched", `traffic goes to ${sideWords(session.plan.target, "new")}`);
}

const UrlSchema = z.url({ protocol: /^https?$/ });

/** The DNS change to make by hand, line by line: the user points the records at the new side. */
export function manualRecords(plan: DeployPlan, next: ServerAddress): string[] {
  const domain = plan.dns.domain;
  if (domain === undefined) {
    return [
      `The app's new address is http://${next.ipv4}. Tell your users (or update the links) to use it.`,
    ];
  }
  const hosts = plan.dns.www ? [domain, `www.${domain}`] : [domain];
  return [
    "Change these DNS records at your DNS provider:",
    ...hosts.flatMap((host) => [
      `  A     ${host} → ${next.ipv4}`,
      ...(next.ipv6 !== undefined ? [`  AAAA  ${host} → ${next.ipv6}`] : []),
    ]),
  ];
}

/** True when the new side has the lost server's address, so no record has to change. */
function sameRecords(session: Pick<MoveSession, "servers">, next: ServerAddress): boolean {
  const { from } = session.servers;
  return from !== undefined && sameIp(from.ipv4, next.ipv4) && from.ipv6 === next.ipv6;
}

/** The web server the new side starts at the switch, in words. */
function edgeWords(plan: DeployPlan): string {
  return plan.target.provider === "portainer"
    ? "the stack's Caddy"
    : EDGE_PROXIES[edgeProxy(plan)].label;
}

/**
 * Step 6 with Cloudflare, or a third-party provider's origin server or records (#607, the new
 * server's proxy checked before an origin changes): the switch plan (an update-only DNS plan over the move's layout; a
 * Portainer old side's records, still the user's, adopted into it with `import` blocks) is made
 * (and, in scripts, approved by hash) before the maintenance window, so no plan or prompt fails
 * while the app is offline; then the window, then the apply. A failed or refused apply rolls back
 * to `deployed`.
 */
async function switchManagedDns(
  session: MoveSession,
  options: Pick<RetargetOptions, "allowDowntime">,
  windowAhead: boolean,
  next: ServerAddress,
): Promise<RetargetResult | undefined> {
  const { deps, plan } = session;
  const move = moveOf(session);
  const fresh = sideWords(plan.target, "new");
  const old = sideWords(move.from.target, "old");
  // Past the window (or without one): the other servers' Alloy sends to the new stack.
  if (!windowAhead) {
    const monitored = await pointMonitoringAfterWindow(session);
    if (monitored !== undefined) return monitored;
  }
  const behind = edgeMove(plan);
  deps.reporter.step(
    behind
      ? `Planning the switch of ${edgeName(plan)}'s origin server to ${fresh}`
      : `Planning the switch of ${plan.dns.domain} to ${fresh}`,
  );
  const lost = isLostMove(session);
  // An old server that was deleted at its provider is one the plan would make again.
  const givenUp = session.gaveUp !== undefined;
  const goneHint =
    move.step === "migrated" && !givenUp && isCloudProvider(move.from.target.provider)
      ? ` If ${old} was deleted or is gone for good, run \`${giveUpCommand(move)}\` instead: the new side has all the data already.`
      : "";
  const files = await useLayout(session, lost ? "finish" : "switched");
  const dns = dnsSwitchPlan(
    session,
    "new",
    behind ? "origin server's switch" : "DNS switch",
    lost || givenUp
      ? `The infrastructure no longer matches what OpsCrew applied. Look at the changes above and at ${behind ? `the origin server in ${edgeName(plan)}'s dashboard` : `the records in ${recordsPlace(plan)}`}, put back what someone changed there, then run \`${givenUp ? session.command : RUN_COMMAND}\` again.${givenUp ? ` ${await goneTooHint(session)}` : ""}`
      : `The infrastructure no longer matches what OpsCrew applied. ${
          thirdPartyEdgeId(plan) === undefined
            ? `Run \`${ABORT_COMMAND}\` to undo the move, then \`opscrew drift\` to see the differences.`
            : `If someone changed what is listed above in ${edgeName(plan)}'s dashboard, put it back there and run \`${RUN_COMMAND}\` again. Otherwise run \`${ABORT_COMMAND}\` to undo the move, \`opscrew drift\` to see the differences and \`opscrew provision\` to settle them, then start the move again.`
        }${goneHint}`,
  );
  const adopted =
    session.adoptRecords !== undefined
      ? [
          `The records of ${plan.dns.domain} were yours: OpsCrew adopts them (an import changes nothing in Cloudflare) and manages them from now on.`,
        ]
      : [];
  const input: InfraPlanInput = {
    action: "switch",
    files,
    check: dns.check,
    // DNS records are not billed: the new side's price was shown with the plan that created it.
    costDelta: null,
    notes: [
      behind
        ? `This points ${edgeName(plan)}'s origin server at ${fresh}, in place. The records of ${plan.dns.domain} stay as they are.`
        : `This points ${plan.dns.domain} at ${fresh}; the records are updated in place.`,
      ...dns.notes,
      ...adopted,
      lost
        ? `Then OpsCrew starts ${edgeWords(plan)} on ${fresh} and checks the app through its domain.`
        : `Then OpsCrew starts ${edgeWords(plan)} on ${fresh}, checks the app through its domain and keeps the app on ${old} stopped. After this the move can no longer be aborted.`,
    ],
    beforeApply: async () => {
      await requireOldSideOpen(session, "switch");
      await recordEdgeOrigin(session, "switching");
    },
  };
  const prepared = await prepareInfraPlan(session, input);
  if (prepared.kind === "pending") {
    // Resumed after the copy (`migrated`): the old app is stopped, so users are offline meanwhile.
    const offline =
      !windowAhead && moveOf(session).oldAppStoppedAt !== undefined
        ? [
            `The app on ${old} is stopped (its data was copied to ${fresh}), so your users are offline until this switch is applied. Apply it soon, or run \`${ABORT_COMMAND}\` to start the old app again and undo the move.`,
          ]
        : [];
    return pendingStop(session, prepared, windowAhead ? ["--allow-downtime"] : [], offline);
  }
  if (windowAhead) {
    if (prepared.kind === "ready" && deps.interactive) {
      deps.reporter.info(
        `The ${behind ? "origin server's" : "DNS"} switch is planned (hash ${prepared.planHash}) and checked; OpsCrew shows it for your approval right after the copy.`,
      );
    }
    const window = await maintenanceWindow(
      session,
      options,
      prepared.kind === "ready" ? prepared.planHash : undefined,
    );
    if (window !== "done") return window;
    const monitored = await pointMonitoringAfterWindow(session);
    if (monitored !== undefined) return monitored;
  }
  if (prepared.kind === "unchanged") {
    await requireOpenOrRollBack(session);
    deps.reporter.info(
      behind
        ? `${edgeName(plan)}'s origin server is ${fresh} already.`
        : `The DNS records of ${plan.dns.domain} already point to ${fresh}.`,
    );
    await recordEdgeOrigin(session, "new");
    const url = UrlSchema.safeParse(prepared.outputs.url);
    await recordSwitched(session, { url: url.success ? url.data : publicUrl(plan, next.ipv4) });
    return undefined;
  }
  let applied: Awaited<ReturnType<typeof applyInfraPlan>>;
  try {
    await checkNewOrigin(session);
    applied = await applyInfraPlan(session, input, prepared.planHash);
  } catch (error) {
    throw await rollBackSwitch(session, error);
  }
  await recordEdgeOrigin(session, "new");
  await recordAdopted(session);
  const url = UrlSchema.safeParse(applied.outputs.url);
  await recordSwitched(session, {
    url: url.success ? url.data : publicUrl(plan, next.ipv4),
    applied: {
      planHash: prepared.planHash,
      ...(applied.approval ? { approval: applied.approval } : {}),
    },
  });
  return undefined;
}

/**
 * Step 6 without managed DNS (`dns.provider` none, with or without a domain): after the window
 * the user changes the records (or the address users reach) and confirms: `dnsSwitched` in
 * scripts, an approval in a terminal. A refused confirmation rolls back to `deployed`.
 */
async function switchByHand(
  session: MoveSession,
  options: Pick<RetargetOptions, "allowDowntime" | "dnsSwitched">,
  windowAhead: boolean,
  next: ServerAddress,
): Promise<RetargetResult | undefined> {
  const { deps, plan } = session;
  const move = moveOf(session);
  if (windowAhead) {
    const window = await maintenanceWindow(session, options);
    if (window !== "done") return window;
  }
  // The other servers' Alloy sends to the new stack from now on.
  const monitored = await pointMonitoringAfterWindow(session);
  if (monitored !== undefined) return monitored;
  const fresh = sideWords(plan.target, "new");
  const old = sideWords(move.from.target, "old");
  const records = manualRecords(plan, next);
  const url = publicUrl(plan, next.ipv4);
  // A new server at the lost one's own address: the records lead there already.
  if (isLostMove(session) && sameRecords(session, next)) {
    await recordSwitched(session, { url: `http://${next.ipv4}` });
    return undefined;
  }
  if (options.dnsSwitched === true) {
    await auditMove(session, {
      kind: "approval",
      actor: "user",
      action: "dns-switched",
      target: fresh,
      decision: "approved",
      detail: `the user confirmed the switch to ${fresh} with --dns-switched`,
    });
  } else if (deps.interactive) {
    const approval = await deps.approvals.request({
      kind: "remote-exec",
      title: `Switch ${plan.app.name} to ${fresh}`,
      details: [
        ...records,
        "",
        ...(moveOf(session).oldAppStoppedAt !== undefined
          ? [
              `The app on ${old} is stopped (its data was copied), so your users are offline ${untilSwitched(plan)}.`,
            ]
          : []),
        isLostMove(session)
          ? `Confirm once you made this change. OpsCrew then starts ${edgeWords(plan)} on ${fresh} and checks the app at ${url}.`
          : `Confirm once you made this change. OpsCrew then starts ${edgeWords(plan)} on ${fresh}, checks the app at ${url} and keeps the app on ${old} stopped. After this the move can no longer be aborted.`,
      ].join("\n"),
    });
    if (!approval.approved) {
      throw await rollBackSwitch(
        session,
        new OpsCrewError("APPROVAL_REFUSED", "The switch was not confirmed."),
      );
    }
  } else {
    deps.reporter.info(records.join("\n"));
    const stoppedNote =
      moveOf(session).oldAppStoppedAt !== undefined
        ? [
            `The app on ${old} is stopped (its data was copied), so users see an error until ${fresh} takes over.`,
          ]
        : [];
    return {
      step: moveOf(session).step,
      done: false,
      next: [...stoppedNote, ...records, `Then run \`${RUN_COMMAND} --dns-switched\`.`],
    };
  }
  await requireOpenOrRollBack(session);
  await recordSwitched(session, { url: `http://${next.ipv4}` });
  return undefined;
}

/** Before a switch whose records lead there already: a closed app rolls it back ({@link rollBackSwitch}). */
async function requireOpenOrRollBack(session: MoveSession): Promise<void> {
  try {
    await requireOldSideOpen(session, "sent");
  } catch (error) {
    throw await rollBackSwitch(session, error);
  }
}

/**
 * Stops before the window and the switch when the firewall of the first app's server came to keep
 * the site's visitors away since the move started, or an apply there stopped halfway, so nobody
 * knows whom it lets in: after the switch the move can't be aborted (spec 108). A move off a lost
 * server can't be aborted even now, so its hint doesn't offer it.
 */
export async function requireVisitorsReach(session: MoveSession): Promise<void> {
  const { deps, plan } = session;
  const web = await siteWebPorts(deps, plan);
  const notice = web?.notice;
  if (notice === undefined || notice.kind === "past") return;
  const { target } = plan;
  const server =
    target.provider === "own" && target.shares !== undefined
      ? `the server of "${target.shares.app}"`
      : sideWords(target, "new");
  const applied = web?.applied;
  const why =
    applied === undefined
      ? "it doesn't know whom its firewall lets reach ports 80 and 443, so it can't tell whether visitors could reach this site there."
      : `its firewall lets ${letsIn(applied)} reach ports 80 and 443, and this site isn't behind ${edgeProvider(applied).displayName}'s proxy, so its visitors couldn't reach it there.`;
  const undo = isLostMove(session) ? "" : ` Or undo the move with \`${ABORT_COMMAND}\`.`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew didn't switch ${plan.app.name} to ${server}: ${why}`,
    { hint: `${notice.step} Then run \`${RUN_COMMAND}\` again.${undo}` },
  );
}

/**
 * Step 6: the switch from `deployed` (the maintenance window first, when the move copies data; off a
 * lost server, the restore of its copy) or
 * from `migrated` (the window is done). Returns a stop, or `undefined` once the step is
 * `switched`.
 */
export async function switchStep(
  session: MoveSession,
  options: Pick<RetargetOptions, "allowDowntime" | "dnsSwitched">,
): Promise<RetargetResult | undefined> {
  // Stops before the window and the switch when the new side's address is unknown here.
  const next = newServer(session);
  const lost = isLostMove(session);
  await requireEdgeValues(session);
  await requireVisitorsReach(session);
  // A lost side's data comes back from its copy before anything is switched, with no window.
  if (lost && moveOf(session).step === "deployed") {
    const stop = await restoreLost(session);
    if (stop !== undefined) return stop;
  }
  if (lost && balancerServes(session.plan)) return switchBehindBalancer(session, next);
  const windowAhead = !lost && moveOf(session).step === "deployed" && copiesData(session.plan);
  if (dnssrvMove(session.plan)) return switchDnssrv(session, options, windowAhead, next);
  if (edgeMove(session.plan) && usesOriginMtls(session.plan)) {
    return switchEdgeOrigin(session, options, windowAhead, next);
  }
  return rootSwitches(session.plan)
    ? switchManagedDns(session, options, windowAhead, next)
    : switchByHand(session, options, windowAhead, next);
}

/**
 * Step 6 behind a provider's load balancer that serves visitors (126, FR-12609): the new server is
 * among its targets since its creation, so nothing is switched. {@link settleSwitch} waits until the
 * balancer takes it in.
 */
async function switchBehindBalancer(
  session: MoveSession,
  next: ServerAddress,
): Promise<RetargetResult | undefined> {
  // The other servers' Alloy sends to the new stack from now on.
  const monitored = await pointMonitoringAfterWindow(session);
  if (monitored !== undefined) return monitored;
  await recordSwitched(session, { url: publicUrl(session.plan, next.ipv4) });
  return undefined;
}

/**
 * Step 6 with the domain in OpsCrew Managed DNS (#187): first the records, still at the old side,
 * get a 60-second TTL; when that changed them, the move stops so resolvers drop the old TTL (up to
 * 5 minutes) before anything is switched. Then the window when the move copies data, and the
 * switch of the records to the new side at 60 seconds, each approved by its hash. A refused or
 * failed switch rolls back as the other switches do. `--finish` puts the 300-second TTL back.
 */
async function switchDnssrv(
  session: MoveSession,
  options: Pick<RetargetOptions, "allowDowntime">,
  windowAhead: boolean,
  next: ServerAddress,
): Promise<RetargetResult | undefined> {
  const { deps, plan } = session;
  const move = moveOf(session);
  const fresh = sideWords(plan.target, "new");
  const old = sideWords(move.from.target, "old");
  const flags = windowAhead ? ["--allow-downtime"] : [];
  // Only before the window: resumed mid-switch (`migrated`), the old app is stopped and the records
  // never point back at it here. Nor with the old side lost: nothing is served there meanwhile.
  if (move.step === "deployed" && !isLostMove(session)) {
    const lowered = await lowerDnssrvTtl(session, oldServer(session), old, flags);
    if ("stop" in lowered) return lowered.stop;
    // Recorded once: every write since the first lowering used the 60-second TTL, so lowering again
    // (after a switch that failed half-way) never restarts the wait.
    if (lowered.outcome.applied && moveOf(session).dnsTtlLoweredAt === undefined) {
      await saveMove(session, {
        ...moveOf(session),
        dnsTtlLoweredAt: deps.clock.now().toISOString(),
      });
    }
    // Resolvers keep the old TTL for up to 5 minutes after it was lowered: the switch waits.
    const loweredAt = moveOf(session).dnsTtlLoweredAt;
    const waited =
      loweredAt === undefined ? TTL_DRAIN_MS : deps.clock.now().getTime() - Date.parse(loweredAt);
    if (waited < TTL_DRAIN_MS) {
      const seconds = Math.ceil((TTL_DRAIN_MS - waited) / 1000);
      return {
        step: moveOf(session).step,
        done: false,
        next: [
          `The records of ${plan.dns.domain} have a ${DNSSRV_CUTOVER_TTL}-second TTL and still point at ${old}. Resolvers may keep the old ${DNSSRV_STANDARD_TTL}-second TTL for ${seconds} more seconds, so OpsCrew switches nothing yet: run \`${RUN_COMMAND}\` again after that.`,
        ],
      };
    }
  }
  // A script sees the switch's plan and its hash before the window stops the app.
  const pending = await previewDnssrvSwitch(session, next, flags);
  if (pending !== undefined) return pending;
  if (windowAhead) {
    const window = await maintenanceWindow(session, options);
    if (window !== "done") return window;
  }
  // The other servers' Alloy sends to the new stack from now on.
  const monitored = await pointMonitoringAfterWindow(session);
  if (monitored !== undefined) return monitored;
  try {
    const switched = await switchDnssrvRecords(session, next, fresh, flags, () =>
      requireOldSideOpen(session, "switch"),
    );
    if ("stop" in switched) return switched.stop;
    // Records that point there already: nothing was written, so nothing asked yet.
    if (!switched.outcome.applied) await requireOldSideOpen(session, "sent");
  } catch (error) {
    throw await rollBackSwitch(session, error);
  }
  await recordSwitched(session, { url: publicUrl(plan, next.ipv4) });
  return undefined;
}

/**
 * Step 6 behind an edge whose origin server OpsCrew sets through the edge's API (#607, Fastly): a
 * script sees that plan's hash before the window stops the app; then the window, the check of the
 * new server's proxy and the change, approved by its hash. A failed one rolls back as the others do.
 */
async function switchEdgeOrigin(
  session: MoveSession,
  options: Pick<RetargetOptions, "allowDowntime">,
  windowAhead: boolean,
  next: ServerAddress,
): Promise<RetargetResult | undefined> {
  const { deps, plan } = session;
  let hash: string | undefined;
  if (!deps.interactive) {
    ({ hash } = await edgeApiStep(session, "new", { planOnly: true }));
    if (hash !== undefined && session.approve !== hash) {
      return pendingStop(session, hash, windowAhead ? ["--allow-downtime"] : []);
    }
  }
  if (windowAhead) {
    const window = await maintenanceWindow(session, options, hash);
    if (window !== "done") return window;
  }
  // The other servers' Alloy sends to the new stack from now on.
  const monitored = await pointMonitoringAfterWindow(session);
  if (monitored !== undefined) return monitored;
  if (hash !== undefined) appliesNow(session, hash);
  try {
    // The change of a run before may have been made although its answer got lost. Then visitors are
    // sent to the new server already, and starting its proxy for a check would let them in.
    const quiet = { ...session, deps: quietly(deps) };
    const left = await edgeApiStep(quiet, "new", { planOnly: true });
    if (left.hash !== undefined) await checkNewOrigin(session);
    const { written } = await edgeApiStep(session, "new", {
      beforeWrite: () => requireOldSideOpen(session, "switch"),
    });
    // An origin that is the new server already: nothing was written, so nothing asked yet.
    if (!written) await requireOldSideOpen(session, "sent");
  } catch (error) {
    throw await rollBackSwitch(session, error);
  }
  await recordSwitched(session, { url: publicUrl(plan, next.ipv4) });
  return undefined;
}

/** What {@link waitForUrl} got. */
export interface UrlAnswer {
  ok: boolean;
  /** The last answer when it isn't `ok`. */
  last?: string;
  /**
   * Cloudflare Access's login page answered there. That is where a request to the app ends, so it
   * is `ok`, but it doesn't show that the app runs.
   */
  login?: true;
}

/**
 * Polls `url` until it answers with a 2xx status or with Cloudflare Access's login page; false (with
 * the last answer) on timeout. With `behindAccess` only that page will do: any other answer means
 * that the app is open.
 */
export async function waitForUrl(
  fetch: FetchLike,
  url: string,
  waits: { sleep?: (ms: number) => Promise<void>; now?: () => number },
  behindAccess = false,
): Promise<UrlAnswer> {
  let last: string | undefined;
  const answer = await pollUntil(
    async (): Promise<UrlAnswer | undefined> => {
      try {
        const { response, login, status } = await visit(fetch, url, {
          follow: true,
          timeoutMs: 15_000,
        });
        await discard(response);
        if (login !== undefined) return { ok: true, login: true };
        if (response.ok && !behindAccess) return { ok: true };
        last = `HTTP ${behindAccess ? status : response.status}`;
        if (behindAccess && isOpenAnswer(status)) last += " to a visitor without a login";
      } catch (error) {
        last = reasonOf(error);
      }
      return undefined;
    },
    { timeoutMs: URL_WAIT_MS, intervalMs: URL_INTERVAL_MS, ...waits },
  );
  return answer ?? { ok: false, ...(last !== undefined ? { last } : {}) };
}

/** The system resolver: every address `hostname` resolves to from this computer. */
export async function systemResolve(hostname: string): Promise<string[]> {
  return (await lookup(hostname, { all: true })).map((entry) => entry.address);
}

/**
 * Without managed DNS the user changed the records: polls (5 minutes) until `hostname` resolves to
 * the new side and no longer to the old one (when its address is known). Returns `undefined` when
 * it does, else the problem.
 */
async function waitForDns(
  session: MoveSession,
  hostname: string,
  addresses: { fresh: readonly (string | undefined)[]; old: readonly (string | undefined)[] },
): Promise<string | undefined> {
  const resolve = session.services.resolve ?? systemResolve;
  const known = (list: readonly (string | undefined)[]) =>
    list.filter((a): a is string => a !== undefined);
  const fresh = known(addresses.fresh);
  const old = known(addresses.old);
  const among = (list: readonly string[], address: string) =>
    list.some((item) => sameIp(item, address));
  let problem = "";
  const settled = await pollUntil(
    async () => {
      try {
        const seen = await resolve(hostname);
        if (seen.some((a) => among(fresh, a)) && !seen.some((a) => among(old, a))) return true;
        problem = `${hostname} does not resolve only to ${sideWords(session.plan.target, "new")} from this computer yet`;
      } catch (error) {
        problem = `${hostname} could not be resolved from this computer (${reasonOf(error)})`;
      }
      return undefined;
    },
    { timeoutMs: URL_WAIT_MS, intervalMs: URL_INTERVAL_MS, ...waitsOf(session.services) },
  );
  return settled ? undefined : problem;
}

/** Where to look when the new side does not serve the app yet, without its address. */
function logsHint(session: MoveSession): string {
  const { plan } = session;
  const where = sideWords(plan.target, "new");
  if (plan.target.provider === "portainer") {
    return `See what happens in your Portainer (the stack ${portainerStackName(plan)}: its caddy and app containers' logs), then run \`${RUN_COMMAND}\` to check again.`;
  }
  const edge = edgeProxy(plan);
  return `See what happens as deploy on ${where}: \`cd /srv/edge && docker compose logs --tail 100 ${edge}\` and \`docker compose logs --tail 100 app\` in the app's folder, then run \`${RUN_COMMAND}\` to check again.`;
}

/**
 * The end of a switch, done again on every later run (and before `--finish`): the new side's edge
 * starts (`startEdge`; a shared edge reloads); without managed DNS the app's domain must resolve
 * to the new side (and no longer to the old one), so the check below reaches the new side and
 * not the old app; the app must answer through its URL within 5 minutes, with Cloudflare Access in
 * the plan its login page on `/` too, and behind a third-party edge with a proof that it answers
 * from the new side (`proveEdge`, #607); then the old side's app
 * stops (`stopApp`) when it still runs, and a move's marker left on the new side goes, so its
 * deploys check the app and say the version is live again (#509). With Cloudflare the applied DNS plan is the proof (a
 * proxied domain resolves to Cloudflare's edge). Returns the site, or stops with `refuse(…)`: the
 * old side is kept.
 */
export async function settleSwitch(
  session: MoveSession,
  refuse: (unsettled: Unsettled) => OpsCrewError,
  /**
   * Stops the app on the old side, which for a managed cloud is no {@link moveSide}. It has asked
   * the user where it can't: so its failure ends the command.
   */
  stopOld?: () => Promise<void>,
): Promise<string> {
  const { deps, plan } = session;
  const move = moveOf(session);
  const next = newServer(session);
  const fresh = sideWords(plan.target, "new");
  const old = sideWords(move.from.target, "old");
  const label = edgeWords(plan);
  const site = publicUrl(plan, next.ipv4);
  const { healthPath } = requireWebProcess(plan, "the move cutover");
  const check = `${site}${healthPath}`;
  const logs = logsHint(session);
  deps.reporter.step(`Starting ${label} on ${fresh}`);
  try {
    await moveSide(session, "new").startEdge(session);
  } catch (error) {
    throw refuse({ problem: `starting ${label} there failed (${reasonOf(error)})`, hint: logs });
  }
  await auditMove(session, {
    kind: "remote-exec",
    action: "start edge",
    target: fresh,
    decision: "approved",
  });
  const domain = plan.dns.domain;
  const behind = edgeMove(plan);
  // Its app at a managed cloud would answer the check below while the change is on its way.
  const ownRecords = managedDns(plan);
  const leaves = isManagedCloudProvider(move.from.target.provider) && !plan.dns.proxied;
  // A lost server's domain that leads to its provider's load balancer stays there (126).
  const balanced = isLostMove(session) && balancerServes(plan);
  if (domain !== undefined && !behind && !balanced && (!ownRecords || leaves)) {
    deps.reporter.step(`Checking that ${domain} resolves to ${fresh} (up to 5 minutes)`);
    const from = session.servers.from;
    const problem = await waitForDns(session, domain, {
      fresh: [next.ipv4, next.ipv6],
      // A new server may have the lost one's address: then it is no old one.
      old: [from?.ipv4, from?.ipv6].filter(
        (at) =>
          ![next.ipv4, next.ipv6].some(
            (mine) => mine !== undefined && at !== undefined && sameIp(mine, at),
          ),
      ),
    });
    if (problem !== undefined) {
      throw refuse({
        problem,
        hint: ownRecords
          ? `OpsCrew changed the records at Cloudflare, which takes a few minutes to reach every DNS server. Wait, then run \`${RUN_COMMAND}\` to check again.`
          : dnssrvMove(plan)
            ? `OpsCrew switched the records in OpsCrew Managed DNS with a ${DNSSRV_CUTOVER_TTL}-second TTL; resolvers may take a few minutes more. Wait, then run \`${RUN_COMMAND}\` to check again.`
            : rootSwitches(plan)
              ? `OpsCrew switched the records at ${edgeName(plan)}; resolvers may keep the old ones for a few minutes. Wait, then run \`${RUN_COMMAND}\` to check again.`
              : `Change the DNS records of ${dnsHosts(plan).join(" and ")} to ${fresh}'s address at your DNS provider (and remove the old addresses), wait until the change reaches this computer, then run \`${RUN_COMMAND}\` to check again.`,
      });
    }
  }
  deps.reporter.step(`Checking the app at ${check} (up to 5 minutes)`);
  const access = behindAccess(plan, healthPath);
  const lastOf = ({ last }: UrlAnswer) =>
    last === undefined ? "" : ` (last answer: ${deps.redactor.redact(last)})`;
  const noLogin = (url: string, seen: UrlAnswer) =>
    refuse({
      problem: `Cloudflare Access's login page did not answer at ${url} within 5 minutes${lastOf(seen)}`,
      hint: `The app belongs behind Cloudflare Access: if it answers there itself, whoever knows the address reaches it. Look at Zero Trust → Access → Applications in the Cloudflare dashboard, then run \`${RUN_COMMAND}\` to check again.`,
    });
  const answer = await waitForUrl(deps.fetch, check, waitsOf(session.services), access);
  if (!answer.ok) {
    if (access) throw noLogin(check, answer);
    const tls =
      domain !== undefined && !behind
        ? `${label} on ${fresh} may still be getting its TLS certificate${managedDns(plan) ? ", or the DNS change has not reached this computer yet" : ""}. `
        : "";
    // The check that stops the old app marks it on that computer only (`stoppedForCheck`).
    const elsewhere =
      behind &&
      !isLostMove(session) &&
      session.gaveUp === undefined &&
      moveOf(session).oldAppStoppedAt === undefined
        ? `If a run on another computer ended while it had the app on ${old} stopped for the edge's check, start that app: ${startOldByHand(plan, old)}. `
        : "";
    throw refuse({
      problem: `the app did not answer at ${check} within 5 minutes${lastOf(answer)}${edgeSwitchedNote(plan, fresh)}`,
      hint: `${tls}${elsewhere}${logs}`,
    });
  }
  if (answer.login === true) deps.reporter.info(behindLogin(check));
  if (plan.security.cloudflareAccess !== undefined && !access) {
    // The health path is open to everybody: what it answered doesn't show that the rest isn't.
    const front = `${site}/`;
    deps.reporter.step(`Checking that ${front} asks for a login (up to 5 minutes)`);
    const seen = await waitForUrl(deps.fetch, front, waitsOf(session.services), true);
    if (!seen.ok) throw noLogin(front, seen);
  }
  if (behind) {
    const unproven = await proveEdge(session, check);
    if (unproven !== undefined) throw refuse(unproven);
  }
  const unbalanced = balanced ? await awaitBalanced(session) : undefined;
  if (unbalanced !== undefined) {
    throw refuse({
      problem: unbalanced,
      hint: `Your other servers go on serving meanwhile. ${logs}`,
    });
  }
  if (
    moveOf(session).oldAppStoppedAt === undefined &&
    !isLostMove(session) &&
    session.gaveUp === undefined
  ) {
    deps.reporter.step(`Stopping the app on ${old} (traffic goes to the new side)`);
    try {
      await (stopOld?.() ?? moveSide(session, "old").stopApp(session));
      await saveMove(session, {
        ...moveOf(session),
        oldAppStoppedAt: deps.clock.now().toISOString(),
      });
      await auditMove(session, {
        kind: "remote-exec",
        action: "stop app",
        target: old,
        decision: "approved",
      });
    } catch (error) {
      if (stopOld !== undefined) throw error;
      deps.reporter.warn(
        `OpsCrew could not stop the app on ${old}: ${reasonOf(error)}. It keeps running until \`${FINISH_COMMAND}\` removes it.`,
      );
    }
  }
  const side = moveSide(session, "new");
  if (side.markMove !== undefined) {
    await side.markMove(session, undefined);
    await auditMove(session, {
      kind: "remote-exec",
      action: "remove the move's marker",
      target: fresh,
      decision: "approved",
    });
  }
  // From here on a deploy reaches the app's other servers again.
  await deployCopies(session);
  return site;
}

/**
 * `opscrew retarget` once the step is `switched` (right after the switch and on every later run):
 * {@link settleSwitch}, then the move waits for `--finish`.
 */
export async function completeSwitch(session: MoveSession): Promise<RetargetResult> {
  const { deps, plan } = session;
  const fresh = sideWords(plan.target, "new");
  const from = moveOf(session).from.target;
  const old = sideWords(from, "old");
  const lost = isLostMove(session);
  const site = await settleSwitch(
    session,
    ({ problem, hint }) =>
      new OpsCrewError(
        "COMMAND_FAILED",
        `The switch to ${fresh} is recorded, but it does not serve the app yet: ${problem}.${lost ? "" : ` ${upperFirst(old)} is kept.`}`,
        { hint: lost ? hint : `${hint} The move can no longer be aborted.` },
      ),
  );
  // The new side receives the traffic (again in the local state if that record was lost).
  await recordServerAddress(deps.paths, newServer(session));
  deps.reporter.success(`${plan.app.name} now runs on ${placeWords(plan.target)} at ${site}.`);
  const cloud = isCloudProvider(from.provider);
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const asks = lost && (await asksOldSide(session));
  return {
    step: "switched",
    done: true,
    next: [
      `Check your app at ${site}.`,
      ...(await movedSiteLines(deps, plan)),
      ...(lost ? [...slotLines(plan, flags), ...rotationText(plan, flags)] : []),
      lost
        ? `When you are happy with it, run \`${FINISH_COMMAND}\`: OpsCrew ${asks ? `asks once more whether ${old} is gone, then forgets it` : `forgets ${old}`} and publishes the final files. It needs nothing from ${old}.`
        : cloud
          ? session.gaveUp !== undefined
            ? `When you are happy with it, run \`${FINISH_COMMAND} ${LOST_FLAG}\` to forget ${old} and what is left of it.`
            : `When you are happy with it, run \`${FINISH_COMMAND}\` to delete ${old} (it is billed until then).`
          : session.gaveUp !== undefined
            ? `When you are happy with it, run \`${FINISH_COMMAND} ${LOST_FLAG}\` to forget ${old}.`
            : `When you are happy with it, run \`${FINISH_COMMAND}\` to remove the app from ${old}.`,
    ],
  };
}

/**
 * Before `--finish` removes anything: {@link settleSwitch} must succeed, so the old side is never
 * removed while the new one does not serve the app (or DNS still leads to the old one).
 */
export async function requireSwitchSettled(session: MoveSession): Promise<void> {
  const fresh = sideWords(session.plan.target, "new");
  const old = sideWords(moveOf(session).from.target, "old");
  await settleSwitch(
    session,
    ({ problem, hint }) =>
      new OpsCrewError(
        "PHASE_PRECONDITION",
        `${upperFirst(fresh)} does not serve the app yet: ${problem}. ${isLostMove(session) ? "Nothing was changed." : `OpsCrew keeps ${old}; nothing was removed.`}`,
        { hint: `${hint} It tells you when the move can be finished.` },
      ),
  );
}
