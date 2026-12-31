/**
 * The uptime check in the user's Cloudflare account (feature 046, `observability.check.runner:
 * cloudflare`): the agents' side of the shared Worker `opscrew-uptime`. Each environment owns one
 * entry there, its state and one secret (the webhook's address); every change is a Cloudflare
 * uptime plan approved by its hash (`cloudflare-apply`), applied by the connector's adapter. This
 * computer records where the entry is (`.opscrew/uptime.json`), so a provision that leaves the
 * Worker, and a destroy, find it. The servers that report their own checks to the Worker (User
 * Story 4) are listed in the entry, and their host step `uptime-report` follows the Cloudflare plan
 * (`reports.ts`).
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  applyUptime,
  type CloudflareClient,
  cloudflareConnector,
  describeUptimePlan,
  inspectUptime,
  parseUptimeState,
  planUptime,
  UPTIME_RESOURCES,
  UptimeApplyError,
  type UptimeDesired,
  type UptimeEntry,
  type UptimePlan,
  type UptimeState,
  uptimeEntryKey,
  uptimeKeptNote,
  uptimeLabel,
  uptimeReportKey,
  uptimeRepository,
  uptimeSecretName,
  uptimeStateKey,
} from "@opscrew/connector-cloudflare";
import type { PhaseName } from "@opscrew/contracts";
import {
  errorText,
  isUserFacingError,
  listText,
  OpsCrewError,
  type ProjectPaths,
  plural,
  writeFileAtomic,
} from "@opscrew/core";
import {
  CHECK_SECRETS,
  checkEnvironmentKey,
  checkHosts,
  UPTIME_WORKER_SCRIPT,
  UPTIME_WORKER_SHA256,
} from "@opscrew/iac-templates";
import { type DeployPlan, onGitHub } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { approveLaterHint } from "../provision/plan-apply";
import { sharedCloudflareClient } from "../provision/shared-cloudflare";
import type { LaterPlan, ProvisionResult, ProvisionServices } from "../provision/types";
import { adapterBlocked, PlanRefusedError, repositoryOf } from "../shared";
import { readValidJson } from "../shared/files";
import { ensureReportKey, type ReportKey, readReportKey } from "./key";
import {
  type ReportServer,
  type ReportServices,
  reportHostPlan,
  reportServers,
  reportSettings,
  unreportedLines,
} from "./reports";
import { WEBHOOK_NAMES } from "./secrets";
import { repositoryCheckSettings, usesUptimeWorker } from "./settings";

const { worker: WORKER, namespace: NAMESPACE } = UPTIME_RESOURCES;

/** The Worker's script as this OpsCrew version ships it. */
const SCRIPT = { content: UPTIME_WORKER_SCRIPT, sha256: UPTIME_WORKER_SHA256 };

/**
 * The longest entry id: a Workers KV key takes 512 bytes, and `report:<id>/<server>` is the longest.
 */
const MAX_ID = 420;

/**
 * `<owner>/<repo>/<app key or name>/<env>`: the environment's id in the Worker, with the repository
 * as `uptimeRepository` writes it.
 */
export function uptimeId(plan: DeployPlan, repository: string): string {
  return `${uptimeRepository(repository)}/${checkEnvironmentKey(plan)}`;
}

/**
 * The environment's entry: the hostnames and health path the Actions check would fetch
 * (`checkHosts`), the repository's webhook kind and the name of its secret. Never an address.
 */
export function uptimeEntry(
  plan: DeployPlan,
  repository: string,
  webhook: UptimeEntry["webhook"],
): UptimeEntry {
  const key = checkEnvironmentKey(plan);
  const at = key.lastIndexOf("/");
  const id = uptimeId(plan, repository);
  if (id.length > MAX_ID) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The repository's name ${repository} is too long for the Cloudflare uptime Worker ${WORKER} (each letter outside a-z takes several characters there). Nothing was changed.`,
      {
        hint: "Give the project or the repository a shorter name, or turn the scheduled check off (`observability.check.enabled: false` in the plan), then run the command again.",
      },
    );
  }
  return {
    version: 1,
    repository: uptimeRepository(repository),
    app: key.slice(0, at),
    environment: key.slice(at + 1),
    hosts: checkHosts(plan),
    webhook,
    secret: uptimeSecretName(id),
  };
}

// --- This computer's record -----------------------------------------------------------------

const UptimeRecordSchema = z.strictObject({
  accountId: z.string().regex(/^[0-9a-f]{32}$/),
  id: z.string().min(1),
  /** The SHA-256 of the report key the entry's Worker secret holds, as this computer wrote it. */
  reportKey: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** Where the entry's servers send their reports, while it lists any. */
  reportUrl: z.url().optional(),
});

/**
 * Where the environment's entry is: the Cloudflare account and the entry's id, and for its
 * servers' reports, the report key the Worker holds (by its SHA-256) and their address.
 */
export type UptimeRecord = z.infer<typeof UptimeRecordSchema>;

function recordFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "uptime.json");
}

/** This computer's record of the environment's entry in the Worker; none without one. */
export function readUptimeRecord(
  paths: Pick<ProjectPaths, "stateDir">,
): Promise<UptimeRecord | undefined> {
  return readValidJson(recordFile(paths), UptimeRecordSchema);
}

async function writeUptimeRecord(paths: Pick<ProjectPaths, "stateDir">, record: UptimeRecord) {
  await writeFileAtomic(recordFile(paths), `${JSON.stringify(record, null, 2)}\n`);
}

async function removeUptimeRecord(paths: Pick<ProjectPaths, "stateDir">) {
  await rm(recordFile(paths), { force: true });
}

/** Where the environment's entry is or goes, and the recorded one that may go in the same plan. */
interface UptimeTarget extends UptimeRecord {
  former?: { id: string; hostnames: string[] };
  /** The recorded entry listed a server, whose timer is still there under that entry. */
  reported?: boolean;
}

/**
 * Where the environment's entry is, or goes: its id from `repository` (else the record's) in the
 * recorded account, else the account of the app's zone. `undefined` when the plan doesn't choose
 * the Worker and this computer recorded none. Stops when the plan chooses the Worker and neither
 * the record nor `repository` names the entry: OpsCrew never passes over an entry it can't find.
 * The recorded entry comes too (`former`, with the plan's hostnames) when `repository` doesn't
 * confirm it: the repository had another owner or name, or has no remote now. It is this
 * environment's only while it checks one of those hostnames, since another app may have taken the
 * repository's old name.
 */
async function uptimeTarget(
  paths: Pick<ProjectPaths, "stateDir">,
  plan: DeployPlan,
  input: { client: Pick<CloudflareClient, "findZone">; repository: string | undefined },
): Promise<UptimeTarget | undefined> {
  const record = await readUptimeRecord(paths);
  const chosen = usesUptimeWorker(plan);
  if (!chosen && record === undefined) return undefined;
  const id = input.repository === undefined ? record?.id : uptimeId(plan, input.repository);
  if (id === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew can't tell which entry of the Cloudflare uptime Worker ${WORKER} is this environment's: this computer has no record of it (.opscrew/uptime.json), and the repository has no remote named origin. Nothing was changed.`,
      {
        hint: "Run the command from the repository's clone that has its remote (origin), or from the computer that provisioned the app.",
      },
    );
  }
  const former =
    record !== undefined &&
    (input.repository === undefined || record.id !== id) &&
    (!chosen || record.id.endsWith(`/${checkEnvironmentKey(plan)}`))
      ? { id: record.id, hostnames: checkHosts(plan).map((host) => host.hostname) }
      : undefined;
  return {
    accountId: record?.accountId ?? (await zoneAccount(input.client, plan)),
    id,
    ...(former === undefined ? {} : { former, reported: record?.reportUrl !== undefined }),
  };
}

/** The account that holds the app's zone, where the Worker runs. */
async function zoneAccount(client: Pick<CloudflareClient, "findZone">, plan: DeployPlan) {
  const domain = plan.dns.domain;
  const zone = domain === undefined ? undefined : await client.findZone(domain);
  if (zone?.accountId !== undefined && zone.accountId !== "") return zone.accountId;
  throw new OpsCrewError(
    "CREDENTIALS_INVALID",
    `Cloudflare did not say which account holds the zone of ${domain ?? "the app's domain"}, where the uptime Worker ${WORKER} runs, so OpsCrew changed nothing there.`,
    {
      hint: "Give CLOUDFLARE_API_TOKEN access to the app's zone and its account, then run the command again.",
    },
  );
}

// --- The plan ---------------------------------------------------------------------------------

/** One environment's uptime plan, with what it was made from and its words. */
export interface UptimeStep {
  client: CloudflareClient;
  target: UptimeRecord;
  plan: UptimePlan;
  desired: UptimeDesired;
  details: string;
  /**
   * The servers' reports, changed after the Cloudflare plan: the `uptime-report` step set up on
   * the app's server (`report`: the entry's server and the report key), or removed from it when
   * the entry listed a server that reports no more. Absent: no host step.
   */
  reports?: {
    plan: DeployPlan;
    services: ReportServices;
    report?: { server: ReportServer; key: ReportKey };
  };
}

/**
 * The webhook's address for the entry's secret, with ntfy's token from `OPSCREW_CHECK_NTFY_TOKEN`:
 * from `OPSCREW_CHECK_WEBHOOK` or, in a terminal, asked with `ask` (never echoed) when the secret
 * must be written and none was given (`stored` false). Both are registered with the redactor.
 * `undefined` when no address was given: the stored secret is kept.
 */
async function webhookAddress(
  deps: Pick<PhaseDeps, "env" | "interactive" | "reporter" | "redactor">,
  input: {
    kind: UptimeEntry["webhook"];
    name: string;
    stored: boolean;
    ask: ProvisionServices["askCheckWebhook"];
  },
): Promise<{ url: string; token?: string } | undefined> {
  const { kind, name, stored, ask } = input;
  let url = deps.env[CHECK_SECRETS.webhook]?.trim();
  if (!url && stored) {
    deps.reporter.info(
      `The uptime Worker already holds the webhook's address for this environment (its secret ${name}), so it is kept. If you changed the webhook to ${WEBHOOK_NAMES[kind]}, set ${CHECK_SECRETS.webhook} to its address and run \`opscrew provision\` again.`,
    );
  }
  if (!url && !stored && deps.interactive && ask !== undefined) {
    url = (
      await ask({
        kind,
        prompt: `Address of the ${WEBHOOK_NAMES[kind]} webhook for the uptime check (stored as a secret of the Cloudflare Worker ${WORKER})`,
      })
    )?.trim();
  }
  if (!url) return undefined;
  const token = kind === "ntfy" ? deps.env[CHECK_SECRETS.ntfyToken]?.trim() : undefined;
  deps.redactor.addLiteral(url, CHECK_SECRETS.webhook);
  if (token) deps.redactor.addLiteral(token, CHECK_SECRETS.ntfyToken);
  return { url, ...(token ? { token } : {}) };
}

/**
 * The stop when the Worker's secret must be written again with the environment's report key (a
 * new key, or another than the one it holds) and no webhook address was given for it.
 */
function reportKeyNeedsAddress(name: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The uptime Worker's secret ${name} doesn't hold this environment's report key, which signs its servers' reports, and writing it again needs the webhook's address. Nothing was changed.`,
    {
      hint: `Set ${CHECK_SECRETS.webhook} to the webhook's address (or run the command in a terminal to be asked for it), then run the command again.`,
    },
  );
}

/**
 * For provision with the Worker chosen: the entry with the servers that report
 * (`reportServers`, and the `rotate` flags with the credentials' ages on), and the webhook's
 * secret (`{ url, token?, report? }` as JSON, registered with the redactor) when it is written: when
 * an address is given, when the Worker has none, and when this computer's record doesn't say the
 * Worker holds the key it keeps (a lost key file gives a new key, and a plan declined or shown
 * only leaves it unwritten): the address is then asked as for a new secret.
 * A new key is made only once the address is known, so the secret always gets it.
 */
async function entryWithReports(
  deps: Pick<PhaseDeps, "paths" | "env" | "interactive" | "reporter" | "redactor" | "clock">,
  input: {
    plan: DeployPlan;
    entry: UptimeEntry;
    stored: boolean;
    ask: ProvisionServices["askCheckWebhook"];
  },
): Promise<{
  entry: UptimeEntry;
  secret?: string;
  report?: { server: ReportServer; key: ReportKey };
}> {
  const { plan, stored } = input;
  const servers = await reportServers(deps, plan);
  const [server] = servers;
  const credentials = plan.observability?.check?.credentials === true;
  const entry: UptimeEntry =
    server === undefined
      ? input.entry
      : {
          ...input.entry,
          servers,
          ...(credentials
            ? { rotate: await commandFlags(deps.paths.root, deps.paths.environment, plan.app.key) }
            : {}),
        };
  const existing =
    server === undefined ? undefined : await readReportKey(deps.paths, deps.redactor);
  const recorded = (await readUptimeRecord(deps.paths))?.reportKey;
  // The Worker holds this computer's key only once a written secret recorded it here (or the
  // recovery copy brought that record back).
  const stale = server !== undefined && (existing === undefined || recorded !== existing.sha256);
  const address = await webhookAddress(deps, {
    kind: entry.webhook,
    name: entry.secret,
    stored: stored && !stale,
    ask: input.ask,
  });
  if (address === undefined) {
    if (stored && stale) throw reportKeyNeedsAddress(entry.secret);
    // Without a stored secret the plan's finding stops the run, and no key is made for nothing.
    return {
      entry,
      ...(server === undefined || existing === undefined
        ? {}
        : { report: { server, key: existing } }),
    };
  }
  const key =
    server === undefined
      ? undefined
      : (existing ?? (await ensureReportKey(deps.paths, deps.redactor)));
  const secret = JSON.stringify({
    ...address,
    ...(key === undefined ? {} : { report: key.value }),
  });
  deps.redactor.addLiteral(secret, entry.secret);
  return {
    entry,
    secret,
    ...(server === undefined || key === undefined ? {} : { report: { server, key } }),
  };
}

/**
 * Inspects the Worker's account and plans the environment's change, read-only: its entry (`want`,
 * provision with the Worker chosen) with its servers and its secret when one is given or asked, or
 * the entry's removal (with `destroy`, the Worker's and the namespace's too when no other entry is
 * left). With `reports` (provision), the servers' host step follows the plan: set up where the
 * entry lists a server, removed where the stored entry, or the recorded one, listed one and the
 * new one lists none.
 */
async function uptimeStep(
  deps: Pick<PhaseDeps, "paths" | "env" | "interactive" | "reporter" | "redactor" | "clock">,
  input: {
    client: CloudflareClient;
    target: UptimeTarget;
    want?: { plan: DeployPlan; repository: string; ask: ProvisionServices["askCheckWebhook"] };
    destroy?: boolean;
    reports?: { plan: DeployPlan; services: ReportServices };
  },
): Promise<UptimeStep> {
  const { client, target, want } = input;
  const facts = await inspectUptime(client, target.accountId);
  let desired: UptimeDesired = {
    id: target.id,
    script: SCRIPT,
    ...(target.former === undefined ? {} : { former: target.former }),
    ...(input.destroy === true ? { destroy: true as const } : {}),
  };
  let report: { server: ReportServer; key: ReportKey } | undefined;
  if (want !== undefined) {
    const kind = (await repositoryCheckSettings(deps.paths, want.plan))?.webhook;
    if (kind === undefined) {
      throw new OpsCrewError(
        "INTERNAL",
        "OpsCrew planned the uptime Worker's entry without the repository's webhook.",
        { hint: "Report this to OpsCrew." },
      );
    }
    const base = uptimeEntry(want.plan, want.repository, kind);
    desired = { ...desired, entry: base };
    // What else blocks the plan stops it before the address is asked.
    const first = planUptime(facts, desired);
    if (first.findings.some((finding) => finding.code !== "secret-missing")) {
      return { client, target, plan: first, desired, details: describeUptimePlan(first) };
    }
    const reporting = await entryWithReports(deps, {
      plan: want.plan,
      entry: base,
      stored: facts.secrets?.includes(base.secret) === true,
      ask: want.ask,
    });
    report = reporting.report;
    desired = {
      ...desired,
      entry: reporting.entry,
      ...(reporting.secret === undefined ? {} : { secret: reporting.secret }),
    };
  }
  const plan = planUptime(facts, desired);
  const listed =
    target.reported === true ||
    [target.id, ...(target.former === undefined ? [] : [target.former.id])].some(
      (id) => (facts.entries[uptimeEntryKey(id)]?.servers ?? []).length > 0,
    );
  const reports =
    input.reports === undefined || (report === undefined && !listed)
      ? undefined
      : { ...input.reports, ...(report === undefined ? {} : { report }) };
  return {
    client,
    target,
    plan,
    desired,
    details: describeUptimePlan(plan),
    ...(reports === undefined ? {} : { reports }),
  };
}

/** The stop on the plan's findings (`PHASE_PRECONDITION`, nothing changed), with the plan shown. */
function requireNoFindings(
  deps: Pick<PhaseDeps, "reporter">,
  step: UptimeStep,
  command: string,
): void {
  if (step.plan.findings.length === 0) return;
  deps.reporter.info(step.details);
  throw adapterBlocked({
    cannot: "OpsCrew cannot apply the Cloudflare uptime plan",
    findings: step.plan.findings,
    blocked: [],
    fallbackHint: `Fix what blocks the Cloudflare uptime plan, then run \`${command}\` again.`,
  });
}

/**
 * Asks the plan's `cloudflare-apply` approval by its hash (with `app`, a destroy's: `allowDestroy`
 * and the typed app name, which the destroy's typed confirmation grants), applies it, audits each
 * change (names only, never the secret) and updates this computer's record.
 */
async function applyStep(
  deps: PhaseDeps,
  step: UptimeStep,
  input: { command: string; phase: PhaseName; app?: string },
): Promise<void> {
  const { plan } = step;
  const label = uptimeLabel(plan.id);
  const destroy = input.app !== undefined;
  const approval = await deps.approvals.request({
    kind: "cloudflare-apply",
    title: `Apply the Cloudflare uptime plan for ${label} (${plural(plan.changes.length, "change")})`,
    details: step.details,
    planHash: plan.hash,
    ...(input.app !== undefined ? { allowDestroy: true, confirmPhrase: input.app } : {}),
  });
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan: "Cloudflare uptime plan",
      ...(approval.reason ? { reason: approval.reason } : {}),
      unchanged:
        "The uptime Worker in Cloudflare was not changed; everything before this step is done.",
      hint: approveLaterHint(input.command, plan.hash, input.app),
    });
  }
  await deps.approvals.assertApprovedCloudflarePlan(plan.hash, { allowDestroy: destroy });
  deps.reporter.step(
    `Changing the Cloudflare uptime Worker for ${label} (${plural(plan.changes.length, "change")})`,
  );
  const audit = (action: string, decision: "approved" | "refused", detail: string) =>
    deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action,
      phase: input.phase,
      target: plan.hash,
      decision,
      detail,
    });
  await audit(
    "cloudflare uptime apply started",
    "approved",
    `${label}: ${plan.changes.map((change) => change.kind).join(", ")}`,
  );
  let applied: Awaited<ReturnType<typeof applyUptime>>;
  try {
    applied = await applyUptime(step.client, plan, step.desired, plan.hash);
  } catch (error) {
    const done = error instanceof UptimeApplyError ? error.applied : [];
    await audit(
      "cloudflare uptime apply failed",
      "refused",
      `changes applied before the failure: ${done.length > 0 ? done.join(", ") : "none"}`,
    );
    throw error;
  }
  for (const kind of applied.applied) {
    await audit(`cloudflare uptime change ${kind}`, "approved", label);
  }
  for (const note of applied.notes) deps.reporter.info(note);
  await recordAfter(deps.paths, step);
  deps.reporter.success(
    `Changed the Cloudflare uptime Worker for ${label} (${plural(applied.applied.length, "change")} applied).`,
  );
}

/**
 * The record once the plan is applied (or has no change): kept with an entry, else removed. With
 * its servers it keeps their report address, and the report key the Worker's secret holds: the
 * planned one when the plan wrote the secret, else the one recorded before.
 */
async function recordAfter(paths: Pick<ProjectPaths, "stateDir">, step: UptimeStep) {
  const { entry, secret } = step.desired;
  if (entry === undefined) {
    await removeUptimeRecord(paths);
    return;
  }
  const before = await readUptimeRecord(paths);
  const reportKey = secret === undefined ? before?.reportKey : step.reports?.report?.key.sha256;
  const reportUrl = (entry.servers ?? []).length > 0 ? step.plan.reportUrl : null;
  await writeUptimeRecord(paths, {
    accountId: step.target.accountId,
    id: step.target.id,
    ...(reportKey === undefined ? {} : { reportKey }),
    ...(reportUrl === null ? {} : { reportUrl }),
  });
}

// --- Provision --------------------------------------------------------------------------------

/**
 * Provision's uptime step, planned read-only before anything changes: with the Worker chosen, the
 * environment's entry, its servers that report (`reportServers`) and its secret in the account of
 * the app's zone (the address from `OPSCREW_CHECK_WEBHOOK`, or with `ask`, in a terminal, asked
 * when the Worker has none for it, or none with this computer's report key, and nothing else blocks
 * the plan); when the plan no longer chooses it and this computer recorded an entry, that entry's
 * removal, its state's and its secret's (the Worker, its trigger and the namespace stay). The
 * servers' host step follows it ({@link provisionUptime}), reached with `services`. Says which
 * servers report nothing ({@link unreportedLines}). Its findings stop the run
 * (`PHASE_PRECONDITION`, nothing changed). `undefined` when there is nothing to plan, which reads
 * nothing.
 */
export async function planProvisionUptime(
  deps: Pick<
    PhaseDeps,
    "paths" | "env" | "interactive" | "reporter" | "redactor" | "fetch" | "version" | "clock"
  >,
  input: {
    plan: DeployPlan;
    /** The repository's GitHub coordinates (its remote), read only when there is a plan to make. */
    github: () => Promise<{ owner: string; repo: string }>;
    services: Pick<ProvisionServices, "askCheckWebhook" | "sharedCloudflare"> & ReportServices;
    command: string;
    ask: boolean;
  },
): Promise<UptimeStep | undefined> {
  const { plan, services } = input;
  const wanted = usesUptimeWorker(plan);
  if (!wanted && (await readUptimeRecord(deps.paths)) === undefined) return undefined;
  for (const line of unreportedLines(plan)) deps.reporter.info(line);
  const { owner, repo } = await input.github();
  const repository = `${owner}/${repo}`;
  const client = sharedCloudflareClient(deps, services);
  const target = await uptimeTarget(deps.paths, plan, { client, repository });
  if (target === undefined) return undefined;
  const ask = input.ask ? services.askCheckWebhook : undefined;
  const step = await uptimeStep(deps, {
    client,
    target,
    ...(wanted ? { want: { plan, repository, ask } } : {}),
    reports: { plan, services },
  });
  requireNoFindings(deps, step, input.command);
  return step;
}

/**
 * Provision's part of the uptime Worker, at its step: the planned `step`
 * ({@link planProvisionUptime}) shown, approved by its hash (`cloudflare-apply`), applied and
 * audited; without changes only this computer's record is updated. Then, with the Worker's entry
 * in place (so it takes their first report), the servers' host step `uptime-report`
 * (`reportHostPlan`), set up or removed, approved by its own hash. With `planOnly` each plan is only
 * shown, with a line naming its hash for scripts. Returns the hash of a Cloudflare plan with
 * changes, and with `planOnly` the host plan's when it has any.
 */
export async function provisionUptime(
  deps: PhaseDeps,
  step: UptimeStep | undefined,
  input: { command: string; phase: PhaseName; planOnly?: boolean; later?: LaterPlan[] },
): Promise<Pick<ProvisionResult, "uptimePlanHash" | "uptimeReportPlanHash">> {
  if (step === undefined) return {};
  const hash = await provisionWorker(deps, step, input);
  const worker = hash === undefined ? {} : { uptimePlanHash: hash };
  const { reports } = step;
  if (reports === undefined) return worker;
  const { report } = reports;
  const url = step.plan.reportUrl;
  if (report !== undefined && url === null) {
    throw new OpsCrewError(
      "INTERNAL",
      "OpsCrew planned the uptime report without the Worker's report address.",
      { hint: "Report this to OpsCrew." },
    );
  }
  const outcome = await reportHostPlan(deps, {
    plan: reports.plan,
    services: reports.services,
    entry: step.target.id,
    ...(report === undefined || url === null
      ? {}
      : {
          report: {
            settings: await reportSettings(deps, reports.plan, {
              url,
              entry: step.target.id,
              server: report.server,
              key: report.key,
            }),
            key: report.key,
          },
        }),
    command: input.command,
    phase: input.phase,
    ...(input.planOnly === true ? { planOnly: true, later: input.later } : {}),
  });
  if (input.planOnly === true && outcome?.plan.steps.some((item) => item.state === "change")) {
    deps.reporter.info(
      `The uptime report has a host plan of its own: uptime-report plan ${outcome.hash}. In a script, approve it too (\`--approve ${outcome.hash}\`).`,
    );
    return { ...worker, uptimeReportPlanHash: outcome.hash };
  }
  return worker;
}

/** {@link provisionUptime}'s Cloudflare plan: the hash of one with changes. */
async function provisionWorker(
  deps: PhaseDeps,
  step: UptimeStep,
  input: { command: string; phase: PhaseName; planOnly?: boolean },
): Promise<string | undefined> {
  if (step.plan.changes.length === 0) {
    deps.reporter.success(
      step.desired.entry !== undefined
        ? "The Cloudflare uptime Worker is already set up for this environment; nothing in Cloudflare changes."
        : "The Cloudflare uptime Worker has no entry of this environment; nothing in Cloudflare changes.",
    );
    const kept = uptimeKeptNote(step.plan);
    if (kept !== undefined) deps.reporter.info(kept);
    if (input.planOnly !== true) await recordAfter(deps.paths, step);
    return undefined;
  }
  deps.reporter.info(step.details);
  if (input.planOnly === true) {
    deps.reporter.info(
      `The uptime check has a Cloudflare plan of its own: Cloudflare uptime plan ${step.plan.hash}. In a script, approve it too (\`--approve ${step.plan.hash}\`).`,
    );
    return step.plan.hash;
  }
  await applyStep(deps, step, { command: input.command, phase: input.phase });
  return step.plan.hash;
}

// --- Destroy ----------------------------------------------------------------------------------

/**
 * Plans, read-only and before the teardown's typed confirmation, the removal of the
 * environment's entry, state and secret from the Worker, and with no other entry left the
 * Worker's (its trigger and secrets) and the namespace's (`desired.destroy`). Stops on the plan's
 * findings before anything changes. `undefined` when the environment has no entry this computer
 * knows of; a plan without changes only removes the record when applied.
 */
export async function planUptimeTeardown(
  deps: Pick<
    PhaseDeps,
    | "paths"
    | "env"
    | "interactive"
    | "reporter"
    | "redactor"
    | "fetch"
    | "version"
    | "clock"
    | "runner"
  >,
  plan: DeployPlan,
  input: {
    services: Pick<ProvisionServices, "sharedCloudflare">;
    github: { owner?: string | undefined; repo?: string | undefined };
    command: string;
  },
): Promise<UptimeStep | undefined> {
  if (!usesUptimeWorker(plan) && (await readUptimeRecord(deps.paths)) === undefined) {
    return undefined;
  }
  // Off GitHub, destroy resolved no repository there: the entry's id has the plan's own.
  const { owner, repo } = onGitHub(plan.cicd)
    ? input.github
    : await repositoryOf(deps, plan).catch(() => ({ owner: undefined, repo: undefined }));
  const client = sharedCloudflareClient(deps, input.services);
  const repository = owner !== undefined && repo !== undefined ? `${owner}/${repo}` : undefined;
  const target = await uptimeTarget(deps.paths, plan, { client, repository });
  if (target === undefined) return undefined;
  const step = await uptimeStep(deps, { client, target, destroy: true });
  requireNoFindings(deps, step, input.command);
  return step;
}

/**
 * The lines of the teardown's typed confirmation that say it also removes the environment's
 * entry from the Worker (and the Worker, with the last entry): the uptime plan's words and hash.
 */
export function uptimeTeardownNote(step: UptimeStep | undefined): string[] {
  if (step === undefined) return [];
  if (step.plan.changes.length === 0) {
    const kept = uptimeKeptNote(step.plan);
    return kept === undefined ? [] : [kept];
  }
  const entries = step.plan.changes.flatMap((c) => (c.kind === "delete-entry" ? [c.key] : []));
  const labels = (entries.length === 0 ? [step.plan.id] : entries).map(uptimeLabel);
  return [
    `This also removes the uptime check's entry for ${listText(labels)} from the Cloudflare Worker ${WORKER}${step.plan.destroys ? `, and the Worker, its trigger and its KV namespace ${NAMESPACE}, which no other entry uses` : ""}:`,
    step.details,
  ];
}

/**
 * Applies the planned removal under the teardown's typed confirmation (`cloudflare-apply` with
 * `allowDestroy` and the app's name, which that confirmation grants; no other question), and
 * removes this computer's record; without changes only the record goes.
 */
export async function applyUptimeTeardown(
  deps: PhaseDeps,
  plan: DeployPlan,
  step: UptimeStep,
  input: { command: string; phase: PhaseName },
): Promise<void> {
  if (step.plan.changes.length === 0) await removeUptimeRecord(deps.paths);
  else await applyStep(deps, step, { ...input, app: plan.app.name });
}

// --- Status -----------------------------------------------------------------------------------

/**
 * The uptime check's lines in `status` for an environment the Worker checks, read from Cloudflare
 * now (read-only, with `CLOUDFLARE_API_TOKEN`): where it runs, the hostnames it checks, and the
 * hostnames its state has down, not behind Cloudflare Access, or not asked, with since when and
 * why, and each listed server's last report (its time and statuses, "reports stopped" after 26
 * hours). A missing Worker or entry says to run `provision`; a line says why instead when
 * Cloudflare cannot be read. Redacted.
 */
export async function uptimeStatusLines(deps: PhaseDeps, plan: DeployPlan): Promise<string[]> {
  const head = `Uptime check (the Cloudflare Worker ${WORKER}, read from Cloudflare now):`;
  const lines = await uptimeState(deps, plan).catch((error: unknown) => {
    if (!isUserFacingError(error)) throw error;
    return [`  OpsCrew could not read it. ${errorText(error)}`];
  });
  return [head, ...lines].map((line) => deps.redactor.redact(line));
}

/** The Worker's reason for a hostname that belongs behind Cloudflare Access and isn't. */
export const UPTIME_OPEN = "not behind Cloudflare Access";

async function uptimeState(deps: PhaseDeps, plan: DeployPlan): Promise<string[]> {
  const client = cloudflareConnector(deps).client;
  if (client === undefined) {
    return ["  OpsCrew could not read it: CLOUDFLARE_API_TOKEN is not set."];
  }
  const record = await readUptimeRecord(deps.paths);
  const repository =
    record === undefined
      ? await repositoryOf(deps, plan).then(({ owner, repo }) => `${owner}/${repo}`)
      : undefined;
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, plan.app.key);
  const target = await uptimeTarget(deps.paths, plan, { client, repository });
  const provision = `Run \`opscrew provision${flags}\` to set it up again.`;
  if (target === undefined) return [`  Not set up: nothing checks the app now. ${provision}`];
  deps.reporter.step("Reading the uptime check's state at Cloudflare (read-only)");
  const facts = await inspectUptime(client, target.accountId);
  if (facts.denied.length > 0) {
    return [
      `  OpsCrew could not read it: the Cloudflare token lacks ${facts.denied.join(" and ")}.`,
    ];
  }
  const entry = facts.entries[uptimeEntryKey(target.id)];
  if (facts.secrets === null || entry === undefined || facts.namespaceId === null) {
    const missing =
      facts.secrets === null ? `The Worker ${WORKER} is` : "This environment's entry is";
    return [
      `  ${missing} missing from the Cloudflare account, so nothing checks the app now. ${provision}`,
    ];
  }
  const text = await client.getKv(target.accountId, facts.namespaceId, uptimeStateKey(target.id));
  const state: UptimeState | undefined =
    text === undefined ? { hosts: {} } : parseUptimeState(text);
  const hosts = entry.hosts.map(({ hostname, healthPath, access }) => {
    const url = `${hostname}${healthPath}`;
    if (access !== true) return url;
    return healthPath === "/"
      ? `${url} (Cloudflare Access's login page, not the app)`
      : `${url} (and Cloudflare Access's login page on /)`;
  });
  const failing = Object.entries(state?.hosts ?? {}).filter(([, host]) => host.status === "down");
  const open = failing.filter(([, host]) => host.reason === UPTIME_OPEN);
  const down = failing.filter(([, host]) => host.reason !== UPTIME_OPEN);
  const closed = Object.entries(state?.hosts ?? {}).filter(([, host]) => host.status === "closed");
  const servers: string[] = [];
  for (const server of entry.servers ?? []) {
    const report = await client.getKv(
      target.accountId,
      facts.namespaceId,
      uptimeReportKey(target.id, server.id),
    );
    servers.push(`    ${server.id}: ${serverText(server, report, deps.clock.now())}`);
  }
  return [
    `  Checked every 5 minutes by the Cloudflare Worker ${WORKER}: ${hosts.join(", ")}`,
    ...(state === undefined
      ? [`  Down: unknown: the Worker's state for this environment is not what it writes.`]
      : down.length === 0
        ? ["  Down: none"]
        : [
            "  Down:",
            ...down.map(
              ([hostname, host]) => `    ${hostname} since ${host.since}: ${host.reason}`,
            ),
          ]),
    ...open.map(
      ([hostname, host]) =>
        `  Not behind Cloudflare Access: ${hostname} since ${host.since}. It belongs there: run \`opscrew provision${flags}\` to put Access back.`,
    ),
    ...Object.entries(state?.unasked ?? {}).map(
      ([hostname, { since, reason }]) => `  Not checked: ${hostname} since ${since}: ${reason}`,
    ),
    ...closed.map(
      ([hostname, host]) => `  Closed for maintenance: ${hostname} since ${host.since}`,
    ),
    ...(servers.length === 0
      ? []
      : ["  Server checks (each server reports its own, on a change and once a day):", ...servers]),
  ];
}

/** How long a server may stay silent before the Worker says its reports stopped: 26 hours. */
const REPORTS_STOP_MS = 26 * 3_600_000;

/** A server's last report as the Worker keeps it (`report:<id>/<server>`): its time and statuses. */
const StoredReportSchema = z.looseObject({
  at: z.number().int().positive(),
  disk: z.looseObject({ status: z.string(), percent: z.number().optional() }),
  snapshot: z.looseObject({ status: z.string() }),
  drill: z.looseObject({ status: z.string() }),
  controller: z
    .looseObject({
      status: z.string(),
      controller: z.string().optional(),
      action: z.string().optional(),
      at: z.string().optional(),
    })
    .optional(),
  certificates: z.array(
    z.looseObject({ hostname: z.string(), status: z.string(), days: z.number().optional() }),
  ),
  credentials: z
    .array(z.looseObject({ name: z.string(), status: z.string(), days: z.number().optional() }))
    .optional(),
});

/** `2026-11-25T10:00:00Z`. */
function utc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * A listed server's line in `status`: its last report's time and statuses (`text`, the Worker's
 * value), "reports stopped" once its last report, or its listing without one, is over 26 hours
 * old.
 */
function serverText(
  server: NonNullable<UptimeEntry["servers"]>[number],
  text: string | undefined,
  now: Date,
): string {
  let json: unknown;
  try {
    json = text === undefined ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  const parsed = StoredReportSchema.safeParse(json);
  const report = parsed.success ? parsed.data : undefined;
  if (text !== undefined && report === undefined) {
    return "its last report is not what the Worker writes.";
  }
  const last = report === undefined ? Date.parse(server.since) : report.at * 1000;
  const hours = Math.floor((now.getTime() - last) / 3_600_000);
  const ago = `${plural(Math.max(hours, 0), "hour")} ago`;
  const stopped = now.getTime() - last > REPORTS_STOP_MS;
  if (report === undefined) {
    return stopped
      ? `reports stopped: none came since it was listed, ${utc(last)} (${ago}).`
      : `no report yet (listed since ${utc(last)}).`;
  }
  const old = (report.credentials ?? []).filter((item) => item.status !== "ok");
  const statuses = [
    `disk ${report.disk.status}${report.disk.percent === undefined ? "" : ` (${report.disk.percent}% used)`}`,
    `snapshot ${report.snapshot.status}`,
    `restore drill ${report.drill.status}`,
    ...(report.controller?.status === "alert"
      ? [
          `controller alert (${report.controller.controller ?? "controller"}: ${report.controller.action ?? "alert"})`,
        ]
      : []),
    ...report.certificates.map(
      (item) =>
        `certificate of ${item.hostname} ${item.status}${item.days === undefined ? "" : ` (${plural(item.days, "day")} left)`}`,
    ),
    ...(report.credentials === undefined
      ? []
      : old.length === 0
        ? ["credentials ok"]
        : old.map(
            (item) =>
              `credential ${item.name} ${item.status}${item.days === undefined ? "" : ` (${plural(item.days, "day")})`}`,
          )),
  ].join(", ");
  return `${stopped ? "reports stopped: the last one came" : "last report"} ${utc(last)} (${ago}): ${statuses}.`;
}
