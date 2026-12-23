/**
 * The plans a `--plan-only` run left to approve, read from its result in one place for the CLI and
 * the MCP server. {@link RESULT_FIELDS} names every field of the result, so a new one that no
 * list knows fails the typecheck instead of being missed by one of them.
 */
import type { ProjectPaths } from "@opscrew/core";
import { type DeployPlan, isServerlessProvider } from "@opscrew/plan-schema";
import { savedLocalPlanChanges } from "../localhost/plan";
import { readSavedPlanChanges, type SavedPlanKind } from "../shared/saved-plan";
import { changesNothing, findSavedPlan } from "./plan-apply";
import { removalConfirmPhrase } from "./servers";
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
  homeRecordsPlanHash: "listed",
  storagePlanHash: "listed",
  backupsPlanHash: "listed",
  planHash: "infrastructure",
  loadBalancerCertificatePlanHash: "listed",
  dnsRecordsPlanHash: "listed",
  hostPlanHash: "host",
  swarmPlanHash: "listed",
  checkKeyPlanHash: "listed",
  stackPlanHash: "stack",
  pagesPlanHash: "listed",
  pagesVerificationPlanHash: "listed",
  hostingPlanHashes: "listed",
  runnerHostPlanHashes: "host",
  serverHostPlanHashes: "host",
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
  mailServer: null,
  previewsApplied: null,
  stackFollowsOriginTls: null,
  stackFollowsRecoveryKey: null,
  stackApplied: null,
  localApplied: null,
  later: null,
  outputs: null,
  prUrl: null,
  branch: null,
  base: null,
  published: null,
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
  homeRecordsPlanHash: "deletion of the address updater's records",
  storagePlanHash: "bucket (object storage)",
  backupsPlanHash: "bucket of the off-server copies",
  planHash: "infrastructure",
  loadBalancerCertificatePlanHash: "deletion of the load balancer's certificate",
  dnsRecordsPlanHash: "OpsCrew Managed DNS records",
  hostPlanHash: "host plan for your server",
  swarmPlanHash: "plan for your Docker Swarm",
  checkKeyPlanHash: "host plan for the scheduled check's key",
  stackPlanHash: "stack plan for your Portainer",
  pagesPlanHash: "Pages plan for GitHub Pages",
  pagesVerificationPlanHash: "GitHub's domain verification record",
  hostingPlanHashes: "hosting plan for your hosting account",
  runnerHostPlanHashes: "host plan for a runner machine",
  serverHostPlanHashes: "host plan for one of the app's servers",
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
  /** The names typed to approve it, because it deletes something; empty for any other. */
  confirm: string[];
}

function labelOf(
  field: PlanField,
  hash: string,
  plan: DeployPlan | undefined,
  result: ProvisionResult,
): string {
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

/** The names typed to approve `field`'s plan. */
function confirmOf(
  field: PlanField,
  saved: SavedPlan | undefined,
  plan: DeployPlan | undefined,
  result: ProvisionResult,
): string[] {
  if (plan === undefined) return [];
  // The extra servers it deletes by their names at the provider (`<app>-<server>`).
  if (field === "planHash" && saved?.hasDestroy)
    return removalConfirmPhrase(plan, saved).split(" ");
  const deletes =
    saved?.hasDestroy === true ||
    field === "homeRecordsPlanHash" ||
    (field === "cloudflarePlanHash" && result.cloudflarePlanDeletes === true) ||
    (field === "postgresRebuildPlanHash" && result.postgresCutover === true);
  return deletes ? [plan.app.name] : [];
}

/**
 * Every plan the `--plan-only` run that returned `result` left to approve, in the order they
 * apply; one that changes nothing is left out. `hints` says what to do about a damaged plan file.
 */
export async function pendingPlans(
  paths: Pick<ProjectPaths, "root" | "files">,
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
        if ((await readSavedPlanChanges(paths, kind, hash, hints[kind])) !== true) continue;
      } else if (kind === "local") {
        if (!(await savedLocalPlanChanges(paths, hash, hints.local))) continue;
      } else {
        saved = await findSavedPlan(paths.files.plansDir, hash);
        // A saved plan that changes nothing can be approved too, but is not listed.
        if (kind === "infrastructure" && (saved === undefined || changesNothing(saved))) continue;
      }
      pending.push({
        field,
        label: labelOf(field, hash, plan, result),
        hash,
        ...(saved === undefined ? {} : { saved }),
        confirm: confirmOf(field, saved, plan, result),
      });
    }
  }
  return pending;
}

/** What a `--plan-only` run says when nothing waits, but a plan can't be made or checked yet. */
export function laterText(later: readonly string[], provision: string): string {
  return `No plan waits for approval now, but something is left. ${later.join(" ")} \`${provision}\` goes on from what is there, and asks before each change.`;
}
