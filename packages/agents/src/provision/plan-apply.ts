import { mkdir, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  CLOUDFLARE_HOSTING_PERMISSIONS,
  CLOUDFLARE_TOKEN_PAGE,
  CLOUDFLARE_TOKEN_PERMISSIONS,
} from "@opscrew/connector-cloudflare";
import {
  type ApprovalRecord,
  type IacEngine,
  type Money,
  type PhaseName,
  type PlanSummary,
  type PolicyResult,
  SEVERITIES,
  type ServerSnapshotApi,
  type VpsProviderId,
} from "@opscrew/contracts";
import {
  errorText,
  formatMoney,
  listText,
  OpsCrewError,
  type ProjectPaths,
  plural,
  type Redactor,
  redactOutput,
  taxLabel,
  tfstateFile,
  toPosixRelative,
  writeFileAtomic,
} from "@opscrew/core";
import { checkDialect, engineLabel, hashFile } from "@opscrew/iac-engine";
import type { RenderedFile } from "@opscrew/iac-templates";
import {
  backupsRootDir,
  pagesVerificationRootDir,
  storageRootDir,
  usesTunnel,
} from "@opscrew/iac-templates";
import {
  type CloudProvider,
  type DeployPlan,
  isCloudTarget,
  isHostingTarget,
  isServerlessProvider,
  readArtifact,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import {
  blockingPolicyFailures,
  type EvaluatePlanPoliciesOptions,
  evaluatePlanPolicies,
  type PlanKind,
} from "@opscrew/secops";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { orderPageBackupsText, orderPageProviders } from "../design/backups";
import { planProvider, providerProfile, vpsConnector } from "../providers";
import { describeChanges, PlanRefusedError, writePlan } from "../shared";
import { applyWithConnectorRemoval } from "../shared/connector-removal";
import { readValidJson } from "../shared/files";
import { type FirewallApis, removeFirewalls, syncFirewalls } from "../shared/firewalls";
import type { HostPlanOutcome } from "../shared/host-plan";
import {
  markWantedBackups,
  type ProviderBackupsApis,
  syncProviderBackups,
} from "../shared/provider-backups";
import {
  applyServerFirewallUpdates,
  type ExistingServerFirewallsRead,
  readExistingServerFirewalls,
  type ServerFirewallRun,
} from "../shared/server-firewall";
import { extraCloudServers } from "../shared/servers";
import { engineErrorBlocks } from "../shared/tunnel-connections";
import { neededScopes } from "./credentials";
import { maskSensitivePlanJson, plannedImports } from "./plan-json";
import type { SavedPlan } from "./types";
import {
  accessTokenPermissions,
  CLOUDFLARE_ACCESS_PERMISSIONS,
  tunnelTokenPermissions,
} from "./zero-trust";

export interface PlanAndApplyOptions {
  engine: IacEngine;
  /** Absolute root module directory. */
  dir: string;
  /** Engine environment: provider tokens and `TF_ENCRYPTION`. Never logged. */
  env: Record<string, string | undefined>;
  /**
   * Input variables passed to `plan` (`-var`), also when a plan is made again, and to its apply;
   * never a secret (a move's ids of the account it goes to).
   */
  vars?: Record<string, string>;
  deployPlan: DeployPlan;
  /** Rendered files, checked for engine-specific constructs before planning. */
  files: readonly RenderedFile[];
  /** Apply the saved plan with this hash instead of planning again. */
  approvePlanHash?: string;
  planOnly?: boolean;
  /** Command named in hints, for example `opscrew dns` (default `opscrew provision`). */
  command?: string;
  /** Phase recorded in the audit log (default `provision`). */
  phase?: PhaseName;
  /**
   * Awaited once the plan is made (or the saved one found) and passed the policies, before it is
   * saved, asked about or applied, also with `planOnly` and for a plan without changes. It may
   * throw to stop there: a plan it refuses is never saved, so its hash can't be approved.
   */
  planMade?: (plan: SavedPlan) => Promise<void>;
  /**
   * Plain-English warnings added to the `iac-apply` approval details: a fixed list, or computed
   * from the plan about to be shown for approval (this run's plan, or the saved plan of
   * `approvePlanHash`). Not asked for when no approval is requested (`planOnly`, no changes).
   */
  approvalNotes?:
    | readonly string[]
    | ((plan: SavedPlan) => readonly string[] | Promise<readonly string[]>);
  /**
   * Awaited once the approval is granted and checked, right before the engine applies the plan;
   * never on a refusal, with `planOnly` or for a plan without changes. It may throw to stop before
   * the apply (for example: the host change that removes a tunnel's connector goes first).
   */
  beforeApply?: (plan: SavedPlan) => Promise<void>;
  /**
   * Awaited once the plan is applied and recorded as applied, before the firewalls are set (which
   * may fail): what must follow every successful apply (the cancel dates of the servers it
   * cancelled, and recording the infra apply approval), which a run that plans nothing new could
   * not do again.
   */
  afterApply?: (plan: SavedPlan, approval?: ApprovalRecord) => Promise<void>;
  /**
   * Hears of a failed apply, with the redacted engine log, before the error is thrown; it may throw
   * a plainer error of its own instead (the `storage` root's bucket name taken).
   */
  applyFailed?: (log: string, plan: SavedPlan) => void;
  /** The state file (default: the deployment's, `stateFile`); the `storage` root has its own. */
  statePath?: string;
  /**
   * The saved plan file's name ending (default `.tfplan`; `-removal.tfplan` with `destroy`; always
   * {@link MOVE_PLAN_SUFFIX} with `move`).
   */
  planSuffix?: string;
  /** What a refusal calls the plan (default `infrastructure plan`). */
  planNoun?: string;
  /**
   * Monthly cost change shown with the approval. Default: the plan's monthly cost (the plan
   * creates the deployment's servers); `null` for a server the user owns. `null`: the plan changes
   * nothing that is billed (a DNS switch), so the approval claims no cost change.
   */
  costDelta?: Money | null;
  /**
   * True for a plan whose approval claims no monthly cost change, while its summary still quotes the
   * cost: a server it cancels at the end of its term stays billed until then, so nothing is saved
   * before.
   */
  withoutCostDelta?: (plan: SavedPlan) => boolean;
  /**
   * Added after the hint of a failed apply of `plan` (a server the plan cancels may have been
   * refused, and is shut down already); none for most plans.
   */
  failedNote?: (plan: SavedPlan) => string | undefined;
  /**
   * The monthly price of what this plan creates alone (a bucket root's), with where it comes
   * from: the summary and the approval show it instead of the deployment's monthly cost.
   */
  price?: PlanPrice;
  /**
   * Plan the removal of every resource in the state (`plan -destroy`), for example the old DNS
   * records or tunnel before an own server switches between public and tunnel mode. Such a plan
   * deletes resources, so its approval needs the typed app name.
   */
  destroy?: boolean;
  /** Title of the approval instead of the default "Apply the infrastructure plan on …". */
  approvalTitle?: string;
  /**
   * The name typed to approve a plan that deletes or replaces anything, from the plan shown
   * (default: the app's name).
   */
  confirmPhrase?: (plan: SavedPlan) => string;
  /** True for a plan that deletes nothing and needs that typed name all the same. */
  needsName?: (plan: SavedPlan) => boolean;
  /**
   * The next step when the provider cannot create the server's size in its location, instead of
   * "Run `opscrew design` to pick another …, then run the command again" (a move picks another
   * option by starting again).
   */
  redesignHint?: string;
  /** The firewalls of the providers whose connector applies them (default: their connectors'). */
  firewalls?: FirewallApis | undefined;
  /**
   * The automated backups of the providers whose connector turns them on (default: their
   * connectors').
   */
  providerBackups?: ProviderBackupsApis | undefined;
  /**
   * The server API of a provider whose connector removes its servers (default: its connector's):
   * a server the plan removes there is cancelled through it before the apply (ADR 0029, D10).
   */
  servers?: ((provider: CloudProvider) => ServerSnapshotApi | undefined) | undefined;
  /**
   * A plan of a move to another Cloudflare account (its shadow states): saved under
   * {@link MOVE_PLAN_SUFFIX}, which only such a run applies; no firewall or provider-backup
   * follow-ups (it changes no server); hints name `OPSCREW_NEW_CLOUDFLARE_API_TOKEN`, the token of
   * the account it goes to. Callers pass `costDelta: null`.
   */
  move?: boolean;
  /**
   * The variable the hints name for the Cloudflare token the plan runs with (default
   * `CLOUDFLARE_API_TOKEN`; `OPSCREW_NEW_CLOUDFLARE_API_TOKEN` with `move`): a move's plan in the
   * account it leaves runs with that account's own token.
   */
  tokenVar?: string;
  /**
   * In-place updates for existing servers whose provider has no cloud firewall (`firewallCheck:
   * "server"`, issue #62): reads `/etc/opscrew/firewall-networks.json` over SSH before policy
   * checks and emits/applies a SHA-256 hash-approved `server-firewall` host plan when networks
   * differ.
   */
  serverFirewall?: ServerFirewallRun | undefined;
}

/**
 * How a plan is made: `plan -destroy` with `destroy`, `-var`s with `vars`. The same for a plan
 * made again.
 */
function planRunOptions(options: Pick<PlanAndApplyOptions, "env" | "vars" | "destroy">) {
  return {
    env: options.env,
    ...(options.vars !== undefined ? { vars: options.vars } : {}),
    ...(options.destroy === true ? { destroy: true } : {}),
  };
}

/** The variable that holds the Cloudflare token the plan's Cloudflare resources are made with. */
function cloudflareTokenVar(options: Pick<PlanAndApplyOptions, "move" | "tokenVar">): string {
  if (options.tokenVar !== undefined) return options.tokenVar;
  return options.move === true ? "OPSCREW_NEW_CLOUDFLARE_API_TOKEN" : "CLOUDFLARE_API_TOKEN";
}

/** Engine log text meaning an API refused the token's permissions (HTTP 403, read-only token). */
const FORBIDDEN =
  /:\s*403\b|\bforbidden\b|not authori[sz]ed|insufficient[_ ]permissions?|missing (?:the )?(?:required )?scopes?|token_readonly|only allowed to perform GET requests/i;

/** Engine log text naming the provider's API or resources, so a 403 is blamed on the right token. */
function providerApi(provider: VpsProviderId): RegExp {
  // A server the user owns has no provider API: no engine error is blamed on a provider token.
  return provider === "own" ? /(?!)/ : cloudProvider(provider).credentials.apiPattern;
}

const CLOUDFLARE_API = /api\.cloudflare\.com|cloudflare_/i;

/** A provider outage (HTTP 502/503), not a size that is unavailable in the location. */
const SERVICE_DOWN = /service (?:temporarily )?unavailable|\b50[23]\b/i;

/** The error blocks of an engine log; the whole log is one block when it has no `Error:` line. */
function errorBlocks(log: string): string[] {
  const blocks = engineErrorBlocks(log);
  return blocks.length > 0 ? blocks : [log];
}

/**
 * Whose API an error block came from: the resource address the engine prints in the block
 * (`with module.dns.…` or `with module.server.…`), else the only API or resource type it names.
 */
function blockOwner(block: string, provider: VpsProviderId): "cloudflare" | "provider" | undefined {
  if (/\bwith module\.(?:dns|tunnel|portainer_tunnel|access)\./.test(block)) return "cloudflare";
  if (/\bwith module\.server\./.test(block)) return "provider";
  const cloudflare = CLOUDFLARE_API.test(block);
  const named = providerApi(provider).test(block);
  if (cloudflare && !named) return "cloudflare";
  if (named && !cloudflare) return "provider";
  return undefined;
}

/** The resource changes of a saved plan's JSON this file reads: the servers it updates. */
const UpdatedServersSchema = z.object({
  resource_changes: z
    .array(
      z.object({
        type: z.string(),
        change: z.object({
          actions: z.array(z.string()),
          before: z.record(z.string(), z.unknown()).nullable().optional(),
          after: z.record(z.string(), z.unknown()).nullable().optional(),
        }),
      }),
    )
    .optional(),
});

/** The names of the servers (`resourceType`) `planJson` updates in place. */
function updatedServerNames(planJson: unknown, resourceType: string): string[] {
  const parsed = UpdatedServersSchema.safeParse(planJson);
  if (!parsed.success) return [];
  return (parsed.data.resource_changes ?? []).flatMap((rc) => {
    if (rc.type !== resourceType || !rc.change.actions.includes("update")) return [];
    const name = rc.change.after?.name ?? rc.change.before?.name;
    return typeof name === "string" ? [name] : [];
  });
}

/** Provider statuses of a server that is on. */
const RUNNING = new Set(["running", "active"]);

/**
 * After a failed apply that updated a server OpsCrew created at a provider that switches a server
 * off to change it and leaves it off when the change fails (`offAfterRefusedResize`: Hetzner, live
 * 2026-11-20, with a type it had none of in the location), each such server that is off is started
 * again through the provider's connector (`servers` in tests). Returns what to say, or `undefined`
 * when no server can be off.
 */
async function startUpdatedServers(
  deps: PhaseDeps,
  deployPlan: DeployPlan,
  saved: Pick<SavedPlan, "planJson">,
  servers: PlanAndApplyOptions["servers"],
): Promise<string | undefined> {
  // Only a server OpsCrew created has a type its provider changes (Portainer, sites and the
  // user's own servers have none).
  if (!isCloudTarget(deployPlan.target)) return undefined;
  const provider = deployPlan.target.provider;
  if (!cloudProvider(provider).offering.offAfterRefusedResize) return undefined;
  const profile = providerProfile(provider);
  const names = updatedServerNames(saved.planJson, profile.serverResourceType);
  if (names.length === 0) return undefined;
  const { displayName, serverNoun: noun, consoleUrl } = profile;
  const api = servers === undefined ? vpsConnector(provider, deps).servers : servers(provider);
  const check = (name: string) =>
    `Check that the ${noun} ${name} is on in ${displayName}'s console (${consoleUrl}) and start it there if it isn't.`;
  if (api === undefined) return names.map(check).join(" ");
  const found = await api.findAppServers(deployPlan.app.name, names).catch(() => undefined);
  const lines: string[] = [];
  for (const name of names) {
    const server = found?.find((item) => item.name === name);
    if (server === undefined) {
      lines.push(check(name));
      continue;
    }
    if (RUNNING.has(server.status)) continue;
    const failure = await api.powerOn(server.id).then(
      () => undefined,
      (error: unknown) => error,
    );
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: "start server",
      target: name,
      decision: failure === undefined ? "allow" : "refused",
      detail: `after a failed apply: ${failure === undefined ? "started" : "start failed"}`,
    });
    lines.push(
      failure === undefined
        ? `${displayName} switched the ${noun} ${name} off to change it and the change failed, so OpsCrew started it again.`
        : `${displayName} switched the ${noun} ${name} off to change it, the change failed, and starting it again failed too (${deps.redactor.redact(errorText(failure))}): it is off, so the app is offline. Start it in ${displayName}'s console (${consoleUrl}).`,
    );
  }
  return lines.length > 0 ? lines.join(" ") : undefined;
}

/**
 * Next step after a failed apply, in the plan provider's words: an exhausted server limit, a token
 * without a needed permission (blamed on the token of the API whose error block holds the 403), a
 * size unavailable in the location (then `redesignHint`, when given), or else "fix and re-run".
 */
function applyFailureHint(
  deps: PhaseDeps,
  log: string,
  options: Pick<PlanAndApplyOptions, "deployPlan" | "redesignHint" | "move" | "tokenVar">,
  command: string,
): string {
  const { deployPlan } = options;
  const tokenVar = cloudflareTokenVar(options);
  switch (deployPlan.target.provider) {
    case "portainer":
      return cloudflareFailureHint(log, tunnelTokenPermissions(), command, tokenVar);
    case "cloudflare-workers": {
      const permissions = [
        ...CLOUDFLARE_TOKEN_PERMISSIONS,
        ...CLOUDFLARE_HOSTING_PERMISSIONS,
        ...(deployPlan.security.cloudflareAccess !== undefined
          ? CLOUDFLARE_ACCESS_PERMISSIONS
          : []),
      ];
      return cloudflareFailureHint(log, permissions.join(", "), command, tokenVar);
    }
    case "github-pages":
      return cloudflareFailureHint(log, CLOUDFLARE_TOKEN_PERMISSIONS.join(", "), command, tokenVar);
  }
  const provider = planProvider(deployPlan);
  const profile = providerProfile(provider);
  const { displayName, serverNoun } = profile;
  const kept = "Nothing that was already created is removed.";
  const blocks = errorBlocks(log);
  const errors = blocks.join("\n");
  if (profile.serverLimit.test(errors)) {
    return `Your ${displayName} account reached its ${serverNoun} limit, so it cannot create another ${serverNoun}. Delete a ${serverNoun} you no longer need or ask ${displayName} for a higher limit on your account page (${profile.accountUrl}), then run \`${command}\` again. ${kept}`;
  }
  const refused = new Set(
    blocks.filter((block) => FORBIDDEN.test(block)).map((block) => blockOwner(block, provider)),
  );
  if (refused.has("cloudflare") && !refused.has("provider")) {
    return cloudflareRefusedHint(
      usesTunnel(deployPlan)
        ? tunnelTokenPermissions()
        : deployPlan.security.cloudflareAccess !== undefined
          ? accessTokenPermissions()
          : CLOUDFLARE_TOKEN_PERMISSIONS.join(", "),
      command,
      tokenVar,
    );
  }
  if (refused.has("provider")) {
    const requirement = vpsConnector(provider, deps).credentials;
    // Credentials that are a set (`tokenMode: all`) are replaced together, every variable named.
    if (profile.tokenMode === "all") {
      return `${displayName} refused the request, so its API credentials probably lack a permission OpsCrew needs. Create new ones at ${requirement.createUrl}, set ${listText(profile.tokenVars)} to them, then run \`${command}\` again. ${kept}`;
    }
    return `${displayName} refused the request, so the API token is probably missing a permission OpsCrew needs. Create a token at ${requirement.createUrl} with ${neededScopes(requirement)}, set ${profile.tokenVars[0]} to it, then run \`${command}\` again. ${kept}`;
  }
  const target = deployPlan.target;
  // Only a server OpsCrew creates can have a size that is unavailable (a Portainer target
  // returned above).
  if (isCloudTarget(target) && profile.unavailable.test(errors) && !SERVICE_DOWN.test(errors)) {
    const { serverType, location } = target;
    const size = cloudProvider(target.provider).sizeNoun;
    const next =
      options.redesignHint ??
      `Run \`opscrew design\` to pick another ${size} or location, then run \`${command}\` again. ${kept}`;
    return `${displayName} cannot create a ${serverType} ${serverNoun} in ${location} right now (the ${size} is unavailable or out of stock there). ${next}`;
  }
  return plansRemainingHint(command);
}

/**
 * Next step after a failed apply of infrastructure that is only Cloudflare's: the user's Portainer
 * (tunnels, their routes and Access) and the server-less targets (a Worker and its custom domains,
 * or GitHub Pages' DNS records). A refused request is the Cloudflare token's, which needs
 * `permissions`; anything else is "fix and re-run". OpsCrew creates no server there, so no
 * provider limit or size applies. `tokenVar` holds the Cloudflare token.
 */
function cloudflareFailureHint(
  log: string,
  permissions: string,
  command: string,
  tokenVar: string,
): string {
  if (errorBlocks(log).some((block) => FORBIDDEN.test(block))) {
    return cloudflareRefusedHint(permissions, command, tokenVar);
  }
  return plansRemainingHint(command);
}

/** Next step after a failed apply that planning again recovers from. */
function plansRemainingHint(command: string): string {
  return `Fix the cause shown above, then run \`${command}\` again; it plans the remaining changes.`;
}

/**
 * Next step when Cloudflare refused a request of the apply: a token with `permissions`, set in
 * `tokenVar`.
 */
function cloudflareRefusedHint(permissions: string, command: string, tokenVar: string): string {
  return `Cloudflare refused the request, so the Cloudflare API token is probably missing a permission OpsCrew needs. Create a token at ${CLOUDFLARE_TOKEN_PAGE} with ${permissions} for the app's zone, set ${tokenVar} to it, then run \`${command}\` again. Nothing that was already created is removed.`;
}

/** File name ending of a saved plan that removes everything in the state (`destroy: true`). */
export const REMOVAL_PLAN_SUFFIX = "-removal.tfplan";

/**
 * File name ending of a credential rotation's saved plan (`opscrew rotate`): only that rotation
 * applies it, never provision, retarget or a Portainer change.
 */
export const ROTATION_PLAN_SUFFIX = "-rotation.tfplan";

/**
 * File name ending of a saved plan of a move to another Cloudflare account (`move`): only that
 * move applies it; {@link planAndApply} refuses it in any other run.
 */
export const MOVE_PLAN_SUFFIX = "-move.tfplan";

export interface PlanAndApplyResult {
  planHash?: string;
  applied: boolean;
  outputs: Record<string, unknown>;
  approval?: ApprovalRecord;
  plan?: SavedPlan;
  /** Host plan outcomes for in-place server firewall updates, if any. */
  serverFirewallPlans?: HostPlanOutcome[];
}

/** `Estimated cost: €4.51 per month (…)`: the deployment's monthly price with its source. */
/** The monthly price of one plan's resources alone, and where it comes from. */
export interface PlanPrice {
  monthly: Money;
  source: string;
  checkedOn: string;
}

function estimatedCost(deployPlan: DeployPlan): string[] {
  const cost = deployPlan.cost.monthly;
  return [
    `Estimated cost: ${formatMoney(cost)} per month (${deployPlan.cost.source === "live" ? "live prices" : `price list of ${deployPlan.cost.asOf.slice(0, 10)}`}, ${taxLabel(cost.currency, deployPlan.cost.pricesIncludeVat)}).`,
    // Backups only the provider's order page prices are not in the estimate (Contabo's).
    ...orderPageProviders([
      ...(isCloudTarget(deployPlan.target) ? [deployPlan.target] : []),
      ...extraCloudServers(deployPlan),
    ]).map((provider) => orderPageBackupsText(provider, "this estimate")),
  ];
}

/** True when the plan only renames resources in the state (`moved` blocks) and changes nothing. */
export function isMovesOnly(saved: Pick<SavedPlan, "changes" | "moves">): boolean {
  return saved.changes.length === 0 && (saved.moves?.length ?? 0) > 0;
}

/** True when the plan has nothing to apply: no changes, no state renames and no imports. */
export function changesNothing(saved: Pick<SavedPlan, "changes" | "moves" | "planJson">): boolean {
  return (
    saved.changes.length === 0 && !isMovesOnly(saved) && plannedImports(saved.planJson).length === 0
  );
}

/**
 * Plain-English plan summary shown before approval (resources, state renames and imports, cost,
 * policies, hash). A plan that only renames resources in the state says that nothing changes in
 * the cloud; with `costUnchanged` (a plan that only updates what is not billed, such as DNS
 * records) the cost line says the cost does not change instead of quoting the deployment's monthly
 * price, and with `price` (a bucket root's) it quotes that price alone. A plan no policy check
 * covers says so instead of "0 passed, 0 failed", which would read as a clean result.
 */
export function describePlan(
  saved: SavedPlan,
  deployPlan: DeployPlan,
  options: { costUnchanged?: boolean; price?: PlanPrice } = {},
): string {
  const lines = [
    `${engineLabel(saved.engine.name)} ${saved.engine.version} plan:`,
    ...describeChanges(saved.changes),
  ];
  const moves = saved.moves ?? [];
  for (const move of moves) {
    lines.push(`  → ${"moved".padEnd(7)} ${move.from} → ${move.to}`);
  }
  const imports = plannedImports(saved.planJson);
  for (const { address, id } of imports) {
    lines.push(`  ← ${"import".padEnd(7)} ${address}${id === undefined ? "" : ` (id ${id})`}`);
  }
  if (isMovesOnly(saved)) {
    lines.push(
      `Changes: none in the cloud; ${plural(moves.length, "resource")} renamed in the infrastructure state only.`,
      "Cost: unchanged (nothing is created, updated or deleted).",
    );
  } else {
    const { create, update, delete: del, replace } = saved.counts;
    const renamed =
      moves.length > 0
        ? ` ${plural(moves.length, "resource")} renamed in the infrastructure state.`
        : "";
    const imported =
      imports.length > 0
        ? ` ${plural(imports.length, "resource")} imported into the infrastructure state.`
        : "";
    lines.push(
      `Changes: ${create} to create, ${update} to update, ${del} to delete, ${replace} to replace.${renamed}${imported}`,
    );
    if (options.costUnchanged === true) {
      lines.push("Cost: unchanged (nothing that is billed is created or deleted).");
    } else if (options.price !== undefined) {
      const { monthly, source, checkedOn } = options.price;
      lines.push(
        `Estimated cost: ${formatMoney(monthly)} per month for what this plan creates (from ${source}, checked on ${checkedOn}).`,
      );
    } else {
      lines.push(...estimatedCost(deployPlan));
    }
  }
  const failed = saved.policy.filter((p) => !p.passed);
  lines.push(
    saved.policy.length === 0
      ? "Security policies: no automated policy check covers this plan's resources. Review each one above yourself before you approve."
      : `Security policies: ${saved.policy.length - failed.length} passed, ${failed.length} failed.`,
  );
  for (const result of saved.policy) {
    lines.push(`  ${result.passed ? "✓" : "✗"} [${result.severity}] ${result.title}`);
    if (!result.passed) lines.push(`      ${result.message}`);
  }
  lines.push(`Plan hash: ${saved.planHash}`);
  return lines.join("\n");
}

const SIDECAR_SUFFIX = ".json";

function sidecarFor(planFile: string): string {
  return `${planFile}${SIDECAR_SUFFIX}`;
}

/** `value` with every string and every object key passed through `redact` (a copy). */
function redactJson(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactJson(item, redact));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [redact(key), redactJson(item, redact)]),
  );
}

/**
 * Writes the sidecar of a saved plan (`<plan file>.json`). Its plan JSON never holds the prior
 * state or a value the plan marks sensitive, and every string and key in it passes through the
 * redactor, so registered secrets and names (Portainer's address and host, server addresses) are
 * masked also where the engine does not mark them (a refreshed tunnel's `connections[].origin_ip`
 * is the address of the host running its connector). Only the plan hash is kept as it is: it is
 * what an approval binds to, and {@link findSavedPlan} takes the plan file from the sidecar's own
 * location, so a masked path cannot misdirect it. So are the project, app and environment it was
 * made for: only that app's environment in that project may apply it.
 */
export async function writePlanSidecar(
  deps: { redactor: Pick<Redactor, "redact">; paths: Omit<PlanOwner, "files"> },
  saved: SavedPlan,
): Promise<void> {
  const masked: SavedPlan = { ...saved, planJson: maskSensitivePlanJson(saved.planJson) };
  const redacted = redactJson(masked, (text) => deps.redactor.redact(text)) as SavedPlan;
  const { projectId, app, environment } = deps.paths;
  const target = { projectId, ...(app === undefined ? {} : { app }), environment };
  const safe = { ...redacted, planHash: saved.planHash, target };
  await writeFileAtomic(sidecarFor(saved.planFile), `${JSON.stringify(safe, null, 2)}\n`);
}

/** The project, app and environment a saved plan is looked up for, and where theirs are saved. */
export interface PlanOwner {
  projectId: string;
  /** A further app's key, absent for the repository's first app. */
  app?: string | undefined;
  environment: string;
  files: Pick<ProjectPaths["files"], "plansDir">;
}

const PlanHashSchema = z.string().regex(/^[0-9a-f]{64}$/i);

/** Just enough of a sidecar to tell which plan it describes. */
const SidecarHashSchema = z.looseObject({ planHash: z.string() });

/** Whose plan it is, in words. */
const ownerText = ({ app, environment }: { app?: string | undefined; environment: string }) =>
  `${app === undefined ? "the repository's first app" : `the app ${app}`} in ${environment}`;

/** A sidecar written by `--plan-only` (or a move's deletion step), checked before any use. */
const SavedPlanSchema = z.object({
  planHash: PlanHashSchema,
  planFile: z.string().min(1),
  dir: z.string(),
  engine: z.object({
    name: z.enum(["tofu", "terraform"]),
    version: z.string(),
    binary: z.string(),
  }),
  createdAt: z.string(),
  changes: z.array(
    z.object({
      address: z.string().min(1),
      type: z.string(),
      name: z.string(),
      provider: z.string(),
      action: z.enum(["create", "update", "delete", "replace", "read", "no-op"]),
    }),
  ),
  moves: z
    .array(z.object({ from: z.string().min(1), to: z.string().min(1), type: z.string() }))
    .optional(),
  counts: z.object({
    create: z.number().int().nonnegative(),
    update: z.number().int().nonnegative(),
    delete: z.number().int().nonnegative(),
    replace: z.number().int().nonnegative(),
  }),
  hasDestroy: z.boolean(),
  policy: z.array(
    z.object({
      policyId: z.string(),
      title: z.string(),
      severity: z.enum(SEVERITIES),
      passed: z.boolean(),
      message: z.string(),
      resource: z.string().optional(),
    }),
  ),
  planJson: z
    .unknown()
    .refine((value) => value !== undefined && value !== null, "the plan JSON is missing"),
  appliedAt: z.string().optional(),
  state: z.object({ lineage: z.string(), serial: z.number() }).optional(),
  /** Whose plan it is: `app` is absent for the first app, all of it in an earlier OpsCrew's. */
  target: z
    .object({ projectId: z.string(), app: z.string().optional(), environment: z.string() })
    .optional(),
});

/** The first problem zod found, as `changes.0.address: …`. */
function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return "unknown problem";
  const path = issue.path.map(String).join(".");
  return path === "" ? issue.message : `${path}: ${issue.message}`;
}

/**
 * The saved plan (from an earlier `--plan-only`) whose hash matches, if any. Sidecars of other
 * plans that cannot be read are ignored; the matching sidecar is validated in full (changes,
 * moves, counts, policies, engine, plan JSON, hash) and an incomplete or damaged one stops with a
 * plain `PLAN_HASH_MISMATCH` error (fail closed: it is never applied or shown as the plan) whose
 * hint is `options.hint` (default: plan again and approve the new hash) and which says what stays
 * as it was (`options.unchanged`, default: nothing was changed). The returned `planFile`
 * is the file beside the sidecar (`<plan file>.json`), not the path stored in it (the redactor may
 * have masked part of that); callers still check that file's hash before applying it.
 *
 * A plan made for another project, app or environment than `owner`'s stops the same way, and so does one
 * that doesn't say whose it is (an earlier OpsCrew saved it). `options.lastApplied` lets only the
 * second through: a plan that is read, never applied, by the hash the app's own plan records.
 */
export async function findSavedPlan(
  owner: PlanOwner,
  planHash: string,
  options: { hint?: string; unchanged?: string; lastApplied?: boolean } = {},
): Promise<SavedPlan | undefined> {
  const { plansDir } = owner.files;
  const stop = (what: string) =>
    new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The saved plan with the hash ${planHash} ${what}, so OpsCrew will not use it. ${options.unchanged ?? "Nothing was changed."}`,
      {
        hint:
          options.hint ??
          "Run the command again without --approve to plan again, review the new plan and approve its hash.",
      },
    );
  let names: string[];
  try {
    names = await readdir(plansDir);
  } catch {
    return undefined;
  }
  const wanted = planHash.toLowerCase();
  for (const name of names
    .filter((n) => n.endsWith(".tfplan.json"))
    .sort()
    .reverse()) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(plansDir, name), "utf8"));
    } catch {
      continue; // an unreadable sidecar cannot name the wanted plan
    }
    const named = SidecarHashSchema.safeParse(raw);
    if (!named.success || named.data.planHash.toLowerCase() !== wanted) continue;
    const saved = SavedPlanSchema.safeParse(raw);
    if (!saved.success) {
      throw stop(`is incomplete or damaged (${firstIssue(saved.error)})`);
    }
    const { moves, planJson, state, target, ...rest } = saved.data;
    if (target === undefined && options.lastApplied !== true) {
      throw stop(
        `doesn't say which app and environment it was made for (an earlier OpsCrew saved it), and this is ${ownerText(owner)}`,
      );
    }
    if (
      target !== undefined &&
      (target.app !== owner.app || target.environment !== owner.environment)
    ) {
      throw stop(`was made for ${ownerText(target)}, and this is ${ownerText(owner)}`);
    }
    if (target !== undefined && target.projectId !== owner.projectId) {
      throw stop("was made for another project");
    }
    const planFile = join(plansDir, name.slice(0, -SIDECAR_SUFFIX.length));
    return {
      ...rest,
      planFile,
      ...(moves !== undefined ? { moves } : {}),
      planJson,
      ...(state === undefined ? {} : { state }),
    };
  }
  return undefined;
}

/**
 * Stops with `PLAN_HASH_MISMATCH` when the saved plan's file is no longer the one that was reviewed
 * (its bytes no longer hash to the approved hash).
 */
export async function requireSavedPlanFile(saved: SavedPlan, command: string): Promise<void> {
  if ((await hashFile(saved.planFile).catch(() => "")) !== saved.planHash) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The saved plan file changed after it was reviewed, so OpsCrew will not apply it.",
      { hint: `Run \`${command} --plan-only\` again and approve the new hash.` },
    );
  }
}

/** Stops with `PLAN_HASH_MISMATCH` when the saved plan was made by the other engine. */
export function requireSavedPlanEngine(saved: SavedPlan, engine: Pick<IacEngine, "info">): void {
  if (saved.engine.name !== engine.info.name) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `That plan was made with ${engineLabel(saved.engine.name)}, but this run uses ${engineLabel(engine.info.name)}.`,
      { hint: `Re-run with --engine ${saved.engine.name}.` },
    );
  }
}

/**
 * A plan as its sidecar keeps it ({@link writePlanSidecar}): the engine's summary (with its state
 * renames, when it has any) and the policy results.
 */
export function savedPlanOf(summary: PlanSummary, policy: PolicyResult[]): SavedPlan {
  return {
    planHash: summary.planHash,
    planFile: summary.planFile,
    dir: summary.dir,
    engine: summary.engine,
    createdAt: summary.createdAt,
    changes: summary.changes,
    ...(summary.moves !== undefined && summary.moves.length > 0 ? { moves: summary.moves } : {}),
    counts: summary.counts,
    hasDestroy: summary.hasDestroy,
    policy,
    planJson: summary.planJson,
  };
}

/** The last `count` lines of an engine log. */
export function lastLines(text: string, count = 8): string {
  return text.trim().split(/\r?\n/).slice(-count).join("\n");
}

/**
 * What the policies are told the plan is of: a removal, one of OpsCrew's own roots beside the app's
 * (a bucket's or GitHub's verification record), by its folder, or, any other folder included, the
 * app's main root, which every policy checks.
 */
function planKindOf(root: string, plan: DeployPlan, made: MadePlan): PlanKind {
  if (made.destroy === true) return "removal";
  const dir = resolve(made.dir);
  // The app's own folder may be named as one of the others would be: it is checked all the same.
  if (dir === resolve(root, plan.infra.dir)) return "app-root";
  const separate = [storageRootDir, backupsRootDir, pagesVerificationRootDir].some(
    (rootDir) => resolve(root, rootDir(plan)) === dir,
  );
  return separate ? "separate-root" : "app-root";
}

/** The part of a root's `terraform.tfvars.json` the policies compare the plan with. */
const RenderedTfvarsSchema = z.looseObject({ ssh_port: z.number().int().optional() });

/** How a plan was made: its root module, the engine's environment, and whether it is a removal. */
export interface MadePlan {
  dir: string;
  env: Record<string, string | undefined>;
  destroy?: boolean;
}

/**
 * A plan the engine just made, as OpsCrew keeps it (its sensitive values masked), and what the
 * policies need to know of how it was made (`root` is the project's): what it is of
 * ({@link planKindOf}) and what OpsCrew gave the engine, so that a value another variables file put
 * in its place is caught: Portainer's address from the environment, and sshd's port as OpsCrew
 * wrote it into the root's `terraform.tfvars.json`.
 */
export async function policyInputs(
  root: string,
  plan: DeployPlan,
  made: MadePlan,
  planJson: unknown,
): Promise<{ planJson: unknown; options: EvaluatePlanPoliciesOptions }> {
  const tfvars = await readValidJson(join(made.dir, "terraform.tfvars.json"), RenderedTfvarsSchema);
  const sshPort = tfvars?.ssh_port;
  return {
    planJson: maskSensitivePlanJson(planJson, {
      portainerOrigin: made.env.TF_VAR_portainer_origin,
    }),
    options: {
      planKind: planKindOf(root, plan, made),
      ...(sshPort === undefined ? {} : { sshPort }),
    },
  };
}

async function freshPlan(
  deps: PhaseDeps,
  options: PlanAndApplyOptions,
): Promise<{ saved: SavedPlan; serverFirewalls?: ExistingServerFirewallsRead }> {
  const { engine, dir, env } = options;
  const statePath = options.statePath ?? tfstateFile(deps.paths);
  await mkdir(deps.paths.files.tfstateDir, { recursive: true });
  await mkdir(deps.paths.files.plansDir, { recursive: true });

  deps.reporter.step(
    `Initialising ${engineLabel(engine.info.name)} in ${toPosixRelative(deps.paths.root, dir)}`,
  );
  await engine.init(dir, { env, backendConfig: { path: statePath } });

  const validation = await engine.validate(dir, { env });
  if (!validation.valid) {
    const errors = validation.diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => `${d.summary}${d.file ? ` (${d.file}${d.line ? `:${d.line}` : ""})` : ""}`);
    throw new OpsCrewError(
      "ENGINE_FAILED",
      `The infrastructure code is not valid: ${errors.join("; ")}.`,
      { hint: "Undo manual edits under opscrew/infra (they are regenerated), then try again." },
    );
  }

  const tfFiles = options.files.filter((f) => /\.(?:tf|tofu)(?:\.json)?$/.test(f.path));
  const issues = checkDialect(tfFiles.map((f) => ({ path: f.path, content: f.content })));
  const unsupported = issues.filter((issue) => issue.onlyIn !== engine.info.name);
  if (unsupported.length > 0) {
    throw new OpsCrewError(
      "ENGINE_FAILED",
      `The infrastructure code uses features ${engineLabel(engine.info.name)} does not support: ${unsupported.map((i) => `${i.message} (${i.file}:${i.line})`).join("; ")}.`,
      { hint: "Remove the engine-specific construct or run with the other engine (--engine)." },
    );
  }
  for (const issue of issues) {
    deps.reporter.warn(`${issue.file}:${issue.line}: ${issue.message}`);
  }

  const stamp = deps.clock.now().toISOString().replace(/[:.]/g, "-");
  const suffix =
    options.move === true
      ? MOVE_PLAN_SUFFIX
      : (options.planSuffix ?? (options.destroy === true ? REMOVAL_PLAN_SUFFIX : ".tfplan"));
  const planFile = join(deps.paths.files.plansDir, `${stamp}${suffix}`);
  deps.reporter.step(
    options.destroy === true
      ? "Planning the removal of the current infrastructure"
      : "Planning the infrastructure changes",
  );
  const summary = await engine.plan(dir, planFile, planRunOptions(options));
  // Policies, summaries and the saved sidecar only ever see non-sensitive values.
  const { planJson, options: made } = await policyInputs(
    deps.paths.root,
    options.deployPlan,
    options,
    summary.planJson,
  );
  const serverFirewalls =
    options.serverFirewall !== undefined && options.move !== true && options.destroy !== true
      ? await readExistingServerFirewalls(
          deps,
          options.serverFirewall,
          planJson,
          options.phase ?? "provision",
        )
      : undefined;
  const policy = evaluatePlanPolicies(planJson, options.deployPlan, {
    ...made,
    ...(serverFirewalls === undefined
      ? {}
      : {
          serverFirewallNetworks: serverFirewalls.networks,
          serverFirewallReadErrors: serverFirewalls.errors,
          inPlaceServerFirewallAddresses: serverFirewalls.reachable,
        }),
  });
  return {
    saved: savedPlanOf({ ...summary, planJson }, policy),
    ...(serverFirewalls !== undefined ? { serverFirewalls } : {}),
  };
}

/**
 * Removes `deployment.destroyedAt` from `opscrew/plan.yaml` before a new apply starts: from then on
 * the deployment may have resources again, even when the apply fails half-way.
 */
export async function clearDestroyedAt(deps: PhaseDeps): Promise<void> {
  const onDisk = await readArtifact("plan", deps.paths.files.plan);
  if (onDisk.deployment.destroyedAt === undefined) return;
  const { destroyedAt: _destroyedAt, ...deployment } = onDisk.deployment;
  await writePlan(deps, deps.paths.files.plan, { ...onDisk, deployment });
}

/** Commands with `--confirm <app>`, which approves a plan that needs the typed app name. */
const CONFIRM_COMMANDS = ["opscrew provision", "opscrew retarget", "opscrew cloudflare move"];

/**
 * How to apply a refused plan later. A plan that needs the typed app name (`confirmPhrase`) also
 * needs `--confirm <app>`; a command without that flag (`opscrew dns`, `opscrew portainer …`)
 * points to a terminal instead, and `opscrew dns` also to `opscrew provision` for scripts.
 */
export function approveLaterHint(
  command: string,
  planHash: string,
  confirmPhrase?: string,
): string {
  if (confirmPhrase === undefined) {
    return `To apply it later without prompts, run: ${command} --approve ${planHash}`;
  }
  if (CONFIRM_COMMANDS.some((name) => command === name || command.startsWith(`${name} `))) {
    // Several names (the app's and the extra servers' it deletes): one `--confirm` each.
    const flags = confirmPhrase
      .split(" ")
      .map((name) => `--confirm ${name}`)
      .join(" ");
    return `To apply it later without prompts, run: ${command} --approve ${planHash} ${flags}`;
  }
  const script =
    command === "opscrew dns"
      ? `, or in a script run \`opscrew provision --plan-only\` and then the command it prints (with --confirm ${confirmPhrase})`
      : "";
  return `This plan deletes or replaces resources, so it needs the app's name: run \`${command}\` in a terminal and type ${confirmPhrase} when asked${script}.`;
}

/**
 * Plan → policies → approval bound to the plan hash → apply (constitution I). With `planOnly` it
 * stops after saving the plan and printing its hash; with `approvePlanHash` it applies the saved
 * plan from that earlier run (plans are never re-made, so the hash the user reviewed is the one
 * applied). Policy failures (critical/high) stop before approval is requested. A plan without
 * changes is "already up to date" only when it has no state renames or imports either: a
 * moves-only plan is approved as a state rename (nothing changes in the cloud), and a plan that
 * imports a server another apply lost is approved with its imports, and both are applied like any
 * other. With `planOnly` a plan that changes nothing is saved too, so its hash can be approved
 * (that run applies nothing). The hooks (`approvalNotes`, `beforeApply`, `applyFailed`) see the
 * plan being approved and applied. After a successful apply, and in a run (not `planOnly`) that finds nothing to
 * apply, the firewalls the providers' connectors apply follow the root's `wanted_firewalls`
 * (`syncFirewalls`); after an apply, those of the servers it removed are deleted first.
 */
export async function planAndApply(
  deps: PhaseDeps,
  options: PlanAndApplyOptions,
): Promise<PlanAndApplyResult> {
  const { engine, dir, env, deployPlan } = options;
  const command = options.command ?? "opscrew provision";
  const move = options.move === true;
  let saved: SavedPlan;
  let serverFirewallsRead: ExistingServerFirewallsRead | undefined;
  if (options.approvePlanHash !== undefined) {
    const found = await findSavedPlan(deps.paths, options.approvePlanHash, {
      hint: `Run \`${command} --plan-only\` again, review the plan and approve the new hash.`,
    });
    if (!found) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `No saved plan has the hash ${options.approvePlanHash}.`,
        {
          hint: `Run \`${command} --plan-only\` again, review the plan and approve the new hash.`,
        },
      );
    }
    await requireSavedPlanFile(found, command);
    // A move's plan holds another Cloudflare account's pieces: only that move applies it.
    if (found.planFile.endsWith(MOVE_PLAN_SUFFIX) && !move) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `The saved plan with the hash ${options.approvePlanHash} belongs to a move to another Cloudflare account, and only that move applies it. Nothing was changed.`,
        {
          hint: `Run \`${command}\` without that hash to plan again, or continue the move with \`opscrew cloudflare move\`.`,
        },
      );
    }
    requireSavedPlanEngine(found, engine);
    saved = found;
  } else {
    const planned = await freshPlan(deps, options);
    saved = planned.saved;
    serverFirewallsRead = planned.serverFirewalls;
  }

  // A server the user owns, the user's Portainer, or an existing Kubernetes cluster costs nothing
  // more: only Cloudflare records, tunnels and Access.
  const ownServer = deployPlan.target.provider === "own";
  const portainer = deployPlan.target.provider === "portainer";
  const kubernetes = deployPlan.target.provider === "kubernetes";
  const costDeltaOption =
    options.price !== undefined
      ? options.price.monthly
      : options.costDelta === undefined && (ownServer || portainer || kubernetes)
        ? null
        : options.costDelta;
  const details = describePlan(saved, deployPlan, {
    costUnchanged: costDeltaOption === null,
    ...(options.price !== undefined ? { price: options.price } : {}),
  });
  deps.reporter.info(details);
  const blocking = blockingPolicyFailures(saved.policy);
  if (blocking.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The plan fails ${blocking.length} security ${blocking.length === 1 ? "policy" : "policies"}: ${blocking.map((p) => p.title).join("; ")}. Nothing was changed.`,
      { hint: blocking.map((p) => p.message).join(" ") },
    );
  }
  await options.planMade?.(saved);

  // A plan that only renames resources in the state (`moved` blocks) or imports them (`import`
  // blocks) still has to be applied.
  const movesOnly = isMovesOnly(saved);
  const imports = plannedImports(saved.planJson).length;
  const connectorRun = {
    deps,
    phase: options.phase ?? "provision",
    command,
    firewalls: options.firewalls,
    backups: options.providerBackups,
  };
  const syncServerFirewalls = async (planOnly: boolean): Promise<HostPlanOutcome[]> => {
    if (options.serverFirewall === undefined || move || options.destroy === true) return [];
    return applyServerFirewallUpdates(deps, {
      run: options.serverFirewall,
      planJson: saved.planJson,
      read: serverFirewallsRead,
      planOnly,
      command,
      phase: options.phase ?? "provision",
    });
  };
  if (changesNothing(saved)) {
    deps.reporter.success("The infrastructure is already up to date.");
    // Saved with --plan-only all the same: the hash shown above can then be approved (a script
    // approves every hash it was shown), and that run lands here again.
    if (options.planOnly === true && options.approvePlanHash === undefined) {
      await writePlanSidecar(deps, saved);
      deps.reporter.info(
        `Saved the plan (hash ${saved.planHash}); it changes nothing, nothing was changed.`,
      );
    }
    const outputs = await engine.output(dir, { env }).catch(() => ({}));
    // A run after a failed firewall sync plans nothing new and sets the firewalls again; it sends
    // again only the backups orders an earlier approved plan recorded as wanted. A move changes no
    // server.
    if (options.planOnly !== true && !move) {
      await syncFirewalls(connectorRun, outputs);
      await syncProviderBackups(connectorRun, outputs);
    }
    const serverFirewallPlans = await syncServerFirewalls(options.planOnly === true);
    return {
      planHash: saved.planHash,
      applied: false,
      outputs,
      plan: saved,
      ...(serverFirewallPlans.length > 0 ? { serverFirewallPlans } : {}),
    };
  }

  if (options.approvePlanHash === undefined) await writePlanSidecar(deps, saved);
  if (options.planOnly) {
    deps.reporter.info(`Saved the plan (hash ${saved.planHash}); nothing was changed.`);
    const serverFirewallPlans = await syncServerFirewalls(true);
    return {
      planHash: saved.planHash,
      applied: false,
      outputs: {},
      plan: saved,
      ...(serverFirewallPlans.length > 0 ? { serverFirewallPlans } : {}),
    };
  }

  const { create, update, delete: del, replace } = saved.counts;
  const cloudflare = deployPlan.dns.provider === "cloudflare";
  // A server the user owns has no provider API: only Cloudflare resources are planned. The user's
  // Portainer has only Cloudflare resources (tunnels, their routes and Access), and so do the
  // server-less targets (a Worker and its custom domains, or GitHub Pages' DNS records) and a
  // hosting account (its hostname's record).
  const cloud = () => providerProfile(planProvider(deployPlan)).displayName;
  const providers =
    portainer ||
    kubernetes ||
    isServerlessProvider(deployPlan.target.provider) ||
    isHostingTarget(deployPlan.target)
      ? "Cloudflare"
      : ownServer
        ? cloudflare
          ? "Cloudflare"
          : "your server's configuration"
        : cloudflare
          ? `${cloud()} and Cloudflare`
          : cloud();
  const notes =
    typeof options.approvalNotes === "function"
      ? await options.approvalNotes(saved)
      : (options.approvalNotes ?? []);
  const costDelta = movesOnly
    ? null
    : costDeltaOption === undefined
      ? deployPlan.cost.monthly
      : costDeltaOption;
  const title = movesOnly
    ? `Rename ${plural(saved.moves?.length ?? 0, "resource")} in the infrastructure state (nothing changes in the cloud)`
    : (options.approvalTitle ??
      `Apply the infrastructure plan on ${providers} (${create} to create, ${update} to update, ${del} to delete, ${replace} to replace${imports > 0 ? `, ${imports} to import` : ""})`);
  const named = saved.hasDestroy || options.needsName?.(saved) === true;
  const confirmPhrase = named ? (options.confirmPhrase?.(saved) ?? deployPlan.app.name) : undefined;
  const approval = await deps.approvals.request({
    kind: "iac-apply",
    title,
    details: notes.length > 0 ? `${details}\n\n${notes.join("\n")}` : details,
    planHash: saved.planHash,
    ...(costDelta !== null && options.withoutCostDelta?.(saved) !== true ? { costDelta } : {}),
    policy: saved.policy,
    ...(confirmPhrase !== undefined ? { allowDestroy: true, confirmPhrase } : {}),
  });
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan: options.planNoun ?? "infrastructure plan",
      ...(approval.reason ? { reason: approval.reason } : {}),
      unchanged: "Nothing was changed.",
      hint: approveLaterHint(command, saved.planHash, confirmPhrase),
    });
  }
  await deps.approvals.assertApprovedPlan(saved.planHash, { allowDestroy: saved.hasDestroy });
  if (options.beforeApply !== undefined) await options.beforeApply(saved);
  if (deployPlan.deployment.destroyedAt !== undefined) await clearDestroyedAt(deps);

  deps.reporter.step(
    movesOnly
      ? "Applying the plan (it only renames resources in the infrastructure state)"
      : "Applying the plan (this usually takes one to three minutes)",
  );
  // A server its provider's Terraform cannot remove is cancelled through its connector first,
  // and the rest planned again (ADR 0029, D10).
  const result = await applyWithConnectorRemoval(
    {
      deps,
      phase: options.phase ?? "provision",
      command,
      engine,
      dir,
      env,
      vars: options.vars,
      servers: options.servers,
      app: deployPlan.app.name,
    },
    saved,
    {
      allowDestroy: saved.hasDestroy,
      replan: (planFile) => engine.plan(dir, planFile, planRunOptions(options)),
    },
  );
  await deps.audit.append({
    kind: "iac",
    actor: "opscrew",
    action: "apply",
    phase: options.phase ?? "provision",
    target: saved.planHash,
    decision: result.ok ? "approved" : "refused",
    detail: result.ok ? "apply finished" : "apply failed",
  });
  if (!result.ok) {
    // The message shows the last lines; the hint reads every error block of the redacted log.
    const fullLog = redactOutput(result.log, deps.redactor.redact);
    options.applyFailed?.(fullLog, saved);
    const restarted = await startUpdatedServers(deps, deployPlan, saved, options.servers);
    throw new OpsCrewError("ENGINE_FAILED", `Applying the plan failed:\n${lastLines(fullLog)}`, {
      hint: [
        restarted,
        applyFailureHint(deps, fullLog, options, command),
        options.failedNote?.(saved),
      ]
        .filter((part) => part !== undefined)
        .join(" "),
    });
  }
  // The automated backups this approved plan turned on, recorded before anything else can fail, so
  // a later run orders them when this one doesn't get to (Contabo's Auto Backup). A move changes no
  // server.
  const backupsTurnedOn = move
    ? []
    : await markWantedBackups(connectorRun, saved.planJson, result.outputs);
  // Its sidecar records the apply, so a script that names the hash again plans afresh.
  await writePlanSidecar(deps, { ...saved, appliedAt: deps.clock.now().toISOString() });
  deps.reporter.success(
    movesOnly
      ? "Renamed the resources in the infrastructure state; nothing changed in the cloud."
      : "Infrastructure applied.",
  );
  await options.afterApply?.(saved, approval);
  if (!move) {
    // The firewalls the providers' Terraform cannot manage (ADR 0029, D8): those of the servers
    // the apply removed go, the others become exactly what the state wants.
    await removeFirewalls(connectorRun, saved.planJson, result.outputs);
    await syncFirewalls(connectorRun, result.outputs);
    // The automated backups the providers' Terraform cannot turn on (Contabo's Auto Backup).
    await syncProviderBackups(connectorRun, result.outputs, backupsTurnedOn);
  }
  const serverFirewallPlans = await syncServerFirewalls(false);
  return {
    planHash: saved.planHash,
    applied: true,
    outputs: result.outputs,
    approval,
    plan: saved,
    ...(serverFirewallPlans.length > 0 ? { serverFirewallPlans } : {}),
  };
}
