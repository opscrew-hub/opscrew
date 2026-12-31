/**
 * The plans a `--plan-only` run left to approve, read from its result in one place for the CLI and
 * the MCP server. {@link RESULT_FIELDS} names every field of the result, so a new one that no
 * list knows fails the typecheck instead of being missed by one of them.
 */
import { join } from "node:path";
import { type ProjectPaths, writeFileAtomic } from "@opscrew/core";
import { type DeployPlan, isServerlessProvider } from "@opscrew/plan-schema";
import { savedLocalPlanChanges } from "../localhost/plan";
import { readSavedPlanChanges, type SavedPlanKind } from "../shared/saved-plan";
import { infraConfirmPhrase, remakesLostServer } from "./lost-guard";
import { laterTexts, notCheckedTexts } from "./more-plans";
import { changesNothing, findSavedPlan } from "./plan-apply";
import type { ProvisionResult, SavedPlan } from "./types";

/**
 * How a field's plan is known to wait: a saved infrastructure plan (`infrastructure`), host, stack
 * or local plan is listed when it changes something; a `listed` one is in the result only when it
 * waits.
 */
type PlanKind = "infrastructure" | SavedPlanKind | "local" | "listed";

/** The result's fields whose name says that they hold a plan's hash. */
type HashField = Extract<keyof ProvisionResult, `${string}PlanHash` | `${string}PlanHashes`>;

/**
 * Every field of provision's result: the kind of the plan whose hash it holds, in the order the
 * plans apply, or `null` for one that holds none. A field missing here, or one named like a plan's
 * hash with `null`, doesn't typecheck.
 */
export const RESULT_FIELDS = {
  postgresRebuildPlanHash: "listed",
  postgresLoginsPlanHash: "listed",
  cloudflarePlanHash: "listed",
  uptimePlanHash: "listed",
  uptimeReportPlanHash: "listed",
  leaveHomeHostPlanHash: "listed",
  homeRecordsPlanHashes: "listed",
  poolPlanHash: "listed",
  storagePlanHash: "listed",
  backupsPlanHash: "listed",
  leftRecordsPlanHash: "listed",
  planHash: "infrastructure",
  loadBalancerCertificatePlanHash: "listed",
  dnsRecordsPlanHash: "listed",
  originHeaderPlanHash: "listed",
  originMtlsPlanHash: "listed",
  hostPlanHash: "host",
  swarmAccessPlanHash: "listed",
  swarmPlanHash: "listed",
  checkKeyPlanHash: "listed",
  stackPlanHash: "stack",
  swarmStepPlanHashes: "listed",
  pagesPlanHash: "listed",
  pagesVerificationPlanHash: "listed",
  hostingPlanHashes: "listed",
  k8sPlanHash: "listed",
  runnerHostPlanHashes: "host",
  serverHostPlanHashes: "host",
  dataMovePlanHash: "listed",
  mailDnsPlanHash: "listed",
  previewsHostPlanHash: "host",
  localPlanHash: "local",
  postgresRebuildSummary: null,
  postgresRebuildArchive: null,
  postgresReleaseStaged: null,
  postgresCutover: null,
  postgresActivated: null,
  postgresCancelled: null,
  postgresCancellationStaged: null,
  cloudflarePlanDeletes: null,
  applied: null,
  hostApplied: null,
  newServer: null,
  mailServer: null,
  previewsApplied: null,
  stackFollowsOriginTls: null,
  stackFollowsRecoveryKey: null,
  stackApplied: null,
  localApplied: null,
  k8sApplied: null,
  typedNames: null,
  planLabels: null,
  confirmRepository: null,
  later: null,
  notChecked: null,
  outputs: null,
  prUrl: null,
  branch: null,
  base: null,
  published: null,
  promotion: null,
  pushed: null,
} as const satisfies Record<keyof ProvisionResult, PlanKind | null> & Record<HashField, PlanKind>;

/** A field of the result that holds the hash of a plan, or the hashes of several. */
export type PlanField = {
  [Field in keyof typeof RESULT_FIELDS]: (typeof RESULT_FIELDS)[Field] extends null ? never : Field;
}[keyof typeof RESULT_FIELDS];

/** The fields that hold plans, in the order those apply. */
export const PLAN_FIELDS = (Object.keys(RESULT_FIELDS) as (keyof typeof RESULT_FIELDS)[]).filter(
  (field): field is PlanField => RESULT_FIELDS[field] !== null,
);

/** What to call each field's plan; {@link labelOf} has the ones that depend on the app. */
const LABELS: Record<PlanField, string> = {
  postgresRebuildPlanHash: "PostgreSQL upgrade plan",
  postgresLoginsPlanHash: "switch to separate PostgreSQL logins",
  cloudflarePlanHash: "Cloudflare plan",
  uptimePlanHash: "Cloudflare uptime plan",
  uptimeReportPlanHash: "host plan for the uptime report",
  leaveHomeHostPlanHash: "host plan that removes the address updater",
  homeRecordsPlanHashes: "deletion of the address updater's records",
  poolPlanHash: "deletion of the servers on demand",
  storagePlanHash: "bucket (object storage)",
  backupsPlanHash: "bucket of the off-server copies",
  leftRecordsPlanHash: "deletion of the DNS records the app no longer uses",
  planHash: "infrastructure",
  loadBalancerCertificatePlanHash: "deletion of the load balancer's certificate",
  dnsRecordsPlanHash: "OpsCrew Managed DNS records",
  originHeaderPlanHash: "secret header the edge provider sends your server",
  originMtlsPlanHash: "client certificate the edge provider shows your server",
  hostPlanHash: "host plan for your server",
  swarmAccessPlanHash: "Cloudflare Access for the app",
  swarmPlanHash: "plan for your Docker Swarm",
  checkKeyPlanHash: "host plan for the scheduled check's key",
  stackPlanHash: "stack plan for your Portainer",
  swarmStepPlanHashes: "plan for what runs beside the app on your Docker Swarm",
  pagesPlanHash: "Pages plan for GitHub Pages",
  pagesVerificationPlanHash: "GitHub's domain verification record",
  hostingPlanHashes: "hosting plan for your hosting account",
  k8sPlanHash: "Kubernetes plan for your cluster",
  runnerHostPlanHashes: "host plan for a runner machine",
  serverHostPlanHashes: "host plan for one of the app's servers",
  dataMovePlanHash: "move of the app's data into or out of the encrypted container",
  mailDnsPlanHash: "mail DNS records",
  previewsHostPlanHash: "host plan for the previews",
  localPlanHash: "local plan for this computer",
};

/** A plan that waits for its approval. */
export interface PendingPlan {
  /** The result's field that holds its hash. */
  field: PlanField;
  /** What to call it. */
  label: string;
  hash: string;
  /** The infrastructure plan saved under that hash, when it is one. */
  saved?: SavedPlan;
  /** The names typed to approve it; empty when its hash is enough. */
  confirm: string[];
  /** The names are typed because it deletes or replaces something. */
  deletes?: true;
}

function labelOf(
  field: PlanField,
  hash: string,
  plan: DeployPlan | undefined,
  result: ProvisionResult,
): string {
  const named = result.planLabels?.[hash];
  if (named !== undefined) return named;
  switch (field) {
    case "postgresRebuildPlanHash":
      if (result.postgresCutover === true) return "PostgreSQL production cutover";
      return result.postgresRebuildSummary?.phase === "enable"
        ? "PostgreSQL extension enablement"
        : LABELS[field];
    case "planHash": {
      // No server of OpsCrew's: only the records and the like at Cloudflare.
      const provider = plan?.target.provider;
      const cloudflare =
        provider !== undefined &&
        (provider === "own" ||
          provider === "portainer" ||
          provider === "hosting" ||
          isServerlessProvider(provider));
      return cloudflare ? "infrastructure (Cloudflare)" : LABELS[field];
    }
    case "serverHostPlanHashes":
      if (result.mailServer === undefined) return LABELS[field];
      return result.mailServer.firewall?.includes(hash)
        ? "host plan for the server's firewall"
        : "host plan for mailcow";
    default:
      return LABELS[field];
  }
}

/** The names typed to approve `field`'s plan, and whether that is because it deletes something. */
function confirmOf(
  field: PlanField,
  hash: string,
  saved: SavedPlan | undefined,
  plan: DeployPlan | undefined,
  result: ProvisionResult,
): Pick<PendingPlan, "confirm" | "deletes"> {
  const typed = result.typedNames?.[hash];
  if (typed !== undefined) {
    return { confirm: typed.phrase.split(" "), ...(typed.deletes ? { deletes: true } : {}) };
  }
  if (plan === undefined) return { confirm: [] };
  // The extra servers it deletes by their names at the provider (`<app>-<server>`), and the app's
  // for an empty server in place of a lost one (feature 105), which deletes nothing.
  if (field === "planHash" && saved !== undefined) {
    if (saved.hasDestroy)
      return { confirm: infraConfirmPhrase(plan, saved).split(" "), deletes: true };
    if (remakesLostServer(plan, saved)) return { confirm: [plan.app.name] };
  }
  const deletes =
    saved?.hasDestroy === true ||
    field === "homeRecordsPlanHashes" ||
    field === "leftRecordsPlanHash" ||
    (field === "cloudflarePlanHash" && result.cloudflarePlanDeletes === true) ||
    (field === "postgresRebuildPlanHash" && result.postgresCutover === true);
  return deletes ? { confirm: [plan.app.name], deletes } : { confirm: [] };
}

/**
 * Every plan the `--plan-only` run that returned `result` left to approve, in the order they
 * apply; one that changes nothing is left out. `hints` says what to do about a damaged plan file.
 */
export async function pendingPlans(
  paths: Pick<ProjectPaths, "root" | "projectId" | "app" | "environment" | "files">,
  plan: DeployPlan | undefined,
  result: ProvisionResult,
  hints: Record<SavedPlanKind | "local", string>,
): Promise<PendingPlan[]> {
  const pending: PendingPlan[] = [];
  for (const field of PLAN_FIELDS) {
    const value = result[field];
    if (value === undefined) continue;
    // The rehearsal ran: its hash says what was approved.
    if (field === "postgresRebuildPlanHash" && result.postgresRebuildArchive !== undefined)
      continue;
    const kind = RESULT_FIELDS[field];
    for (const hash of typeof value === "string" ? [value] : value) {
      let saved: SavedPlan | undefined;
      if (kind === "host" || kind === "stack") {
        const changes = await readSavedPlanChanges(paths, kind, hash, hints[kind]);
        // One approved by a typed name waits too when nothing in Portainer itself changes: the
        // scheduled drills reach it with the deploy branch.
        if (changes !== true && result.typedNames?.[hash] === undefined) continue;
      } else if (kind === "local") {
        if (!(await savedLocalPlanChanges(paths, hash, hints.local))) continue;
      } else {
        saved = await findSavedPlan(paths, hash);
        // A saved plan that changes nothing can be approved too, but is not listed.
        if (kind === "infrastructure" && (saved === undefined || changesNothing(saved))) continue;
      }
      pending.push({
        field,
        label: labelOf(field, hash, plan, result),
        hash,
        ...(saved === undefined ? {} : { saved }),
        ...confirmOf(field, hash, saved, plan, result),
      });
    }
  }
  return pending;
}

/**
 * What a `--plan-only` run says when nothing waits but it isn't the whole story; `undefined` when
 * there is no more to say. What is left (`later`) needs `provision`, a run that applies. What
 * OpsCrew could not look at (`notChecked`) may have nothing to change, so it doesn't stop a
 * finished app from going on with `next`.
 */
export function restText(
  result: Pick<ProvisionResult, "later" | "notChecked">,
  provision: string,
  next: string,
): string | undefined {
  const later = laterTexts(result.later);
  const unchecked = notCheckedText(result);
  if (later.length > 0) {
    return `No plan waits for approval now, but something is left. ${later.join(" ")} \`${provision}\` goes on from what is there, and asks before each change.${unchecked === undefined ? "" : ` ${unchecked}`}`;
  }
  return unchecked === undefined
    ? undefined
    : `No plan waits for approval. ${unchecked} If opscrew/plan.yaml changed since \`${provision}\` last ran, run it again; otherwise go on with ${next}.`;
}

/** What a `--plan-only` run could not look at, as one sentence. */
export function notCheckedText(result: Pick<ProvisionResult, "notChecked">): string | undefined {
  const texts = notCheckedTexts(result.notChecked);
  return texts.length === 0 ? undefined : `Not checked here: ${texts.join("; ")}.`;
}

/**
 * `.opscrew/plans/shown-<hash>.json`: OpsCrew showed a plan with this hash that has no saved plan
 * file of its own, so an `--approve` that names it again, once it was applied, is known for what it
 * is instead of stopping the run as a mistyped infrastructure plan's hash.
 */
export function shownHashFile(paths: Pick<ProjectPaths, "files">, hash: string): string {
  return join(paths.files.plansDir, `shown-${hash.toLowerCase()}.json`);
}

/** Writes {@link shownHashFile} for `hash`. */
export async function keepShownHash(
  paths: Pick<ProjectPaths, "files">,
  hash: string,
): Promise<void> {
  await writeFileAtomic(shownHashFile(paths, hash), `${JSON.stringify({ hash })}\n`);
}

/** {@link keepShownHash} for each plan of a `--plan-only` run's `result` that has no other file. */
export async function keepShownHashes(
  paths: Pick<ProjectPaths, "projectId" | "app" | "environment" | "files">,
  result: ProvisionResult,
): Promise<void> {
  for (const field of PLAN_FIELDS) {
    if (RESULT_FIELDS[field] !== "listed") continue;
    const value = result[field];
    for (const hash of value === undefined ? [] : [value].flat()) {
      if ((await findSavedPlan(paths, hash)) === undefined) {
        await keepShownHash(paths, hash);
      }
    }
  }
}
