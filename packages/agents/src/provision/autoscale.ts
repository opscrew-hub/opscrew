/**
 * Provisioning, copy-control setup, and isolation enforcement for the bounded autoscaling
 * controller (Feature 058 Wave B, ADR 0042 Follow-up PR 6 — version 1 kept pool).
 *
 * Enforces {@link controllerInstallIssues} across `app` AND every server in `statelessCopies`
 * before any host plan is shown or applied, discloses ADR 0042 D3 ("saves no money" in kept-pool
 * mode) and D4 (where the copy-control SSH key lives, what it reaches, and who can exceed recipe
 * limits), installs `opscrew-copy-control` on each copy server, and requires SHA-256 hash-bound
 * approval with `confirmPhrase: "<app>-<env>"` and `allowDestroy: policy.allowScaleInRemoval === true`
 * (ADR 0042 D10).
 */
import { relative } from "node:path";
import {
  AUTOSCALE_DEFAULT_TIMER_INTERVAL_SEC,
  AUTOSCALE_V1_NO_SAVINGS_NOTICE,
  type AutoscaleFacts,
  applyHostPlan,
  autoscaleCredentialDisclosure,
  autoscaleRecipeText,
  COPY_CONTROL_KEY_COMMENT,
  COPY_CONTROL_PRIVATE_KEY_REL,
  COPY_SELF_START_SILENCE_SEC,
  copyControlPublicKeySha256,
  type DesiredAutoscale,
  type DesiredPool,
  type DesiredWebAutoscale,
  type DesiredWorkerScaling,
  HostApplyError,
  type HostPlan,
  hasPoolProgram,
  hasPoolRelease,
  inspectAutoscale,
  normalizeCopyControlPublicKey,
  type PlanCopies,
  planAutoscale,
  planCopyControl,
  planPoolRemoval,
  poolCredentialDisclosure,
  poolRecipeText,
  poolRehearsed,
  rehearsalOf,
  settleHostPlan,
} from "@opscrew/connector-ssh-host";
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import { type ControllerInstallFacts, controllerInstallIssues } from "@opscrew/controllers";
import { listText, OpsCrewError, readTextIfExists, sha256Hex } from "@opscrew/core";
import {
  ACTIVE_COPIES_NOTICE_PREFIX,
  ACTIVE_WORKERS_NOTICE_PREFIX,
  APP_COPY_HEALTH_GATE_PORT,
  balancerCheck,
  IMAGES,
  KEPT_START_SCRIPT,
  LB_HEALTH_CHECK_RETRIES,
  loadBalancerHealthIntervalSeconds,
  oneOffStart,
  shellQuote,
  usesProviderBalancerGate,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  appCopyServers,
  BALANCER_CHECK_PATH,
  type DeployPlan,
  onOneServer,
  poolMonthlyMost,
  poolServers,
  requireWebProcess,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { convertedNote, convertMoney, convertMoneyUp, roundCents } from "../design/cost";
import { publicEndpoints } from "../network";
import {
  applyApprovedHostPlan,
  approveAndApplyHostPlan,
  approveHostPlan,
  type HostAdapterApi,
  type HostPlanOutcome,
  type HostPlanStep,
} from "../shared";
import { poolIdOf, recordPool } from "../shared/pool-id";
import { poolPlace } from "../shared/pool-place";
import {
  keepPoolRecord,
  poolRecordOf,
  readPoolRecord,
  requireNoLeftPool,
} from "../shared/pool-record";
import { extraServers, loginShell } from "../shared/servers";
import { deployShell } from "../status/certificates";
import {
  clearApprovedControllerHash,
  readApprovedControllerHashes,
  recordApprovedControllerHash,
} from "../status/controllers";
import { askBeforeToken, requireListsServers } from "./autoscale-pool";
import { buildCloudIsolationProbeCommand, parseCloudIsolationProbe } from "./crash-loop";
import {
  type CreatedServerInputs,
  type CreatedServersLink,
  createdServerPeers,
  createdServersOf,
  linkCreatedServers,
  requireCreatedServerKeys,
} from "./created-servers";
import { readDeployWorkflow } from "./deploy-workflow";
import { follows } from "./plan-steps";
import { resourceText } from "./pool-from-here";
import {
  missingPoolCredential,
  otherPoolTokenHint,
  type PreparedPool,
  preparePool,
  rehearsalError,
  unlistedServersText,
} from "./pool-install";
import type { ServerReach } from "./secrets";
import type { LaterPlan, ProvisionServices } from "./types";

/** Inspected isolation, alert-path, and installed-controller context for one server. */
export interface AutoscaleServerContext {
  otherApps: readonly string[];
  sharedWithPreviews: boolean;
  otherAppRunner: boolean;
  copyKeyMisplaced: boolean;
  hasAlertPath: boolean;
  autoscaleFacts?: AutoscaleFacts | undefined;
}

/** Optional overrides for testing {@link applyAutoscaleController} without live SSH. */
export interface AutoscaleHostOverrides {
  inspectApp?: (remote: RemoteExec, app: string) => Promise<AutoscaleServerContext>;
  inspectCopy?: (
    remote: RemoteExec,
    app: string,
    server: string,
  ) => Promise<Omit<AutoscaleServerContext, "autoscaleFacts">>;
  ensureCopyKey?: (
    remote: RemoteExec,
    app: string,
  ) => Promise<{ publicKey: string; sha256: string }>;
  apply?: HostAdapterApi["apply"];
  copyRemote?: (server: string) => Promise<RemoteExec>;
  appRemote?: () => Promise<RemoteExec | undefined>;
}

/** Typed confirmation phrase `<app>-<env>` required by ADR 0042 D10. */
export function autoscaleConfirmPhrase(plan: Pick<DeployPlan, "app" | "environment">): string {
  const env = plan.environment?.name ?? "prod";
  return `${plan.app.name}-${env}`;
}

/**
 * Formats one pinned `known_hosts` line for a copy's WireGuard address (and non-22 SSH port) from
 * any known-hosts text already pinned for that server, preserving the exact key algorithm and body.
 */
export function knownHostLineForAddress(
  address: string,
  sshPort: number,
  knownHostsLines: readonly string[] | undefined,
): string | undefined {
  if (knownHostsLines === undefined) return undefined;
  const hostPattern = sshPort === 22 ? address : `[${address}]:${sshPort}`;
  for (const raw of knownHostsLines) {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    const keyType = parts[1] ?? "";
    const keyBody = parts[2] ?? "";
    if (keyType === "" || keyBody === "") continue;
    return `${hostPattern} ${keyType} ${keyBody}`;
  }
  return undefined;
}

/**
 * Builds the dated pricing table and full-pool monthly cost figure required by ADR 0042 D8 &
 * decided point 3 from `plan.cost` (converted into `policy.monthlyBudgetCap.currency`). For copies
 * on demand the figure is the most the environment can cost (amendment of 2026-12-23, point 7), and
 * a copy costs what the dearest web server of the pool does in a whole month.
 */
export function autoscalePricingOf(
  plan: Pick<DeployPlan, "app" | "processes" | "target" | "servers" | "cost" | "scaling">,
  nowIso?: string,
): {
  pricing: DesiredWebAutoscale["pricing"];
  fullPoolMonthlyCost: { amount: number; currency: "EUR" | "USD" };
} {
  const policy = plan.scaling?.autoscale;
  if (policy === undefined) {
    throw new OpsCrewError("INVALID_INPUT", "Plan has no scaling.autoscale policy.");
  }
  const currency = policy.monthlyBudgetCap.currency;
  if (policy.poolMode === "on-demand") return onDemandPricingOf(plan, currency, nowIso);
  const provider = plan.target.provider;
  const serverType =
    provider === "own"
      ? "own"
      : "serverType" in plan.target && typeof plan.target.serverType === "string"
        ? plan.target.serverType
        : "server";
  const asOf = (plan.cost?.asOf ?? nowIso ?? new Date().toISOString()).slice(0, 10);

  const rawTotal =
    plan.cost?.monthly !== undefined ? convertMoney(plan.cost.monthly, currency).amount : 0;
  const monthlyTotal = roundCents(Math.max(0, rawTotal));
  const fullPoolMonthlyCost = { amount: monthlyTotal, currency };

  if (policy.billing === "kept") {
    return {
      pricing: {
        billing: "kept",
        provider,
        serverType,
        monthlyTotal,
        currency,
        asOf,
      },
      fullPoolMonthlyCost,
    };
  }

  const totalWebServers = 1 + policy.statelessCopies.length;
  const breakdown = plan.cost?.breakdown ?? [];
  const serverCosts = breakdown
    .filter((line) => !/load balancer|dns|backup/i.test(line.item))
    .map((line) => convertMoney(line.monthly, currency).amount)
    .filter((n) => Number.isFinite(n) && n > 0);
  const unitMonthlyCost = roundCents(
    serverCosts.length > 0
      ? Math.max(...serverCosts)
      : Math.max(0.01, monthlyTotal / totalWebServers),
  );
  const fixedMonthlyCost = roundCents(
    Math.max(0, monthlyTotal - unitMonthlyCost * totalWebServers),
  );
  return {
    pricing: {
      billing: "per-copy",
      provider,
      serverType,
      unitMonthlyCost,
      fixedMonthlyCost,
      currency,
      asOf,
    },
    fullPoolMonthlyCost,
  };
}

/**
 * {@link autoscalePricingOf} for web copies on demand: what they can cost comes on top of the rest,
 * `app`'s server among it, so that every copy together is exactly the most the design quoted.
 */
function onDemandPricingOf(
  plan: Pick<DeployPlan, "app" | "processes" | "cost" | "scaling">,
  currency: "EUR" | "USD",
  nowIso?: string,
): ReturnType<typeof autoscalePricingOf> {
  const web = poolServers(plan).filter((server) => server.runs === APP_SERVER);
  const pool = plan.scaling?.pool;
  const [first] = web;
  const most = poolMonthlyMost(plan, APP_SERVER);
  if (pool === undefined || first === undefined || most === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The plan has no prices for the servers scaling.autoscale creates on demand. Nothing was changed.",
      { hint: "Run `opscrew design`, which adds them, then try again." },
    );
  }
  const all = convertMoneyUp(most, currency).amount;
  const { amount, asOf } = poolCostOf(plan, currency, nowIso);
  return {
    pricing: {
      billing: "per-copy",
      provider: pool.provider,
      serverType: first.serverType,
      // Every web server has the same type. Not rounded, or their sum could pass the quote.
      unitMonthlyCost: all / web.length,
      fixedMonthlyCost: roundCents(Math.max(0, amount - all)),
      currency,
      asOf: [asOf, first.hourlyPrice.asOf.slice(0, 10)].sort()[0] ?? asOf,
    },
    fullPoolMonthlyCost: { amount, currency },
  };
}

/**
 * Each scaled worker's copy servers' monthly cost, in the cap's currency, from the plan's own
 * per-server cost lines (100, plan decision 3): 0 for a server the user already pays for, and the
 * most its servers on demand can cost. A worker with a server the plan has no price for is left
 * out, which the install check refuses.
 */
export function workerMonthlyCostsOf(
  plan: Pick<DeployPlan, "app" | "processes" | "servers" | "cost" | "scaling">,
): Record<string, number> {
  const policy = plan.scaling?.workerAutoscale;
  if (policy === undefined) return {};
  const { currency } = policy.monthlyBudgetCap;
  const costs: Record<string, number> = {};
  for (const { worker, copies } of policy.workers) {
    if (policy.poolMode === "on-demand") {
      const most = poolMonthlyMost(plan, worker);
      if (most !== undefined) costs[worker] = convertMoneyUp(most, currency).amount;
      continue;
    }
    let total = 0;
    for (const name of copies) {
      if (plan.servers?.find((s) => s.name === name)?.target.provider === "own") continue;
      // `totalCost`'s line of an extra server starts with these words.
      const line = plan.cost?.breakdown.find((l) => l.item.startsWith(`Server ${name} (`));
      total += line === undefined ? Number.NaN : convertMoney(line.monthly, currency).amount;
    }
    if (Number.isFinite(total)) costs[worker] = roundCents(total);
  }
  return costs;
}

/**
 * The whole environment's monthly cost in `currency`, with the most its servers on demand can cost,
 * and the date of its prices.
 */
function poolCostOf(
  plan: Pick<DeployPlan, "app" | "processes" | "cost" | "scaling">,
  currency: "EUR" | "USD",
  nowIso?: string,
): { amount: number; asOf: string } {
  const monthly = plan.cost?.monthly;
  const most = poolMonthlyMost(plan);
  const onDemand = most === undefined ? 0 : convertMoneyUp(most, currency).amount;
  // The most copies on demand can cost is rounded up; a kept pool's cost to the nearest cent.
  const convert = most === undefined ? convertMoney : convertMoneyUp;
  return {
    amount: roundCents(
      Math.max(0, monthly === undefined ? 0 : convert(monthly, currency).amount) + onDemand,
    ),
    asOf: (plan.cost?.asOf ?? nowIso ?? new Date().toISOString()).slice(0, 10),
  };
}

/** What an approval of copies on demand adds when the fixed cost is in another currency. */
function convertedCostNote(plan: Pick<DeployPlan, "cost">, currency: "EUR" | "USD"): string {
  const monthly = plan.cost?.monthly;
  if (monthly === undefined || monthly.currency === currency) return "";
  return `; what always runs is ${convertedNote(monthly)}`;
}

/** What the approval says about the workers the controller scales (feature 100). */
function workerApprovalDetails(
  plan: Pick<DeployPlan, "app" | "environment" | "servers" | "cost" | "scaling" | "processes">,
  interval: number,
  nowIso?: string,
): string[] {
  const policy = plan.scaling?.workerAutoscale;
  if (policy === undefined) return [];
  const { amount, currency } = policy.monthlyBudgetCap;
  const total = poolCostOf(plan, currency, nowIso);
  const costs = workerMonthlyCostsOf(plan);
  return [
    ...policy.workers.map(({ worker, backlog, ...w }) => {
      const cost = costs[worker];
      const count = plan.processes.workers.find((p) => p.name === worker)?.count ?? 1;
      const each =
        count === 1
          ? ""
          : `, each copy ${count} containers (count: ${count}), so ${w.minCopies * count} to ${w.maxCopies * count} in all`;
      return `Worker "${worker}" of ${plan.app.name}: minCopies=${w.minCopies}, maxCopies=${w.maxCopies}${each}, copies on [${[APP_SERVER, ...w.copies].join(", ")}] in this order, backlog in ${backlog.unit} (more above ${backlog.scaleOutAbove}, fewer below ${backlog.scaleInBelow}, for ${backlog.sustainedSeconds}s), cooldownSeconds=${w.cooldownSeconds}s, monthlyShare=${w.monthlyShare.amount} ${w.monthlyShare.currency}/mo (its copy servers cost ${cost === undefined ? "an unknown amount" : `${cost.toFixed(2)} ${currency}`}), allowScaleInRemoval=${w.allowScaleInRemoval}. Backlog command, at most ${backlog.timeoutSeconds}s every ${interval}s: ${backlog.command}`;
    }),
    policy.poolMode === "on-demand"
      ? `Workers' monthlyBudgetCap=${amount} ${currency}/mo; the environment costs at most ${total.amount.toFixed(2)} ${currency}/mo as of ${total.asOf}, with every server on demand running the whole month${convertedCostNote(plan, currency)}.`
      : `Workers' monthlyBudgetCap=${amount} ${currency}/mo; the environment costs ${total.amount.toFixed(2)} ${currency}/mo as of ${total.asOf}, whether a worker's copy runs or not: every server stays yours, so scaling workers saves no money.`,
    `A backlog command runs on server "${APP_SERVER}" in a container of its worker's own service, with that worker's image, values, network and memory limit. Whoever can change the app's image can change what the command does. OpsCrew keeps nothing it prints but one number.`,
    "A worker that is stopped gets its own stop signal and grace period to finish its job, and nothing else changes for it until it has stopped.",
    ...policy.workers
      .filter((w) => w.minCopies === 0)
      .map(
        (w) =>
          `Worker "${w.worker}" may stop on every server (minCopies=0): its jobs then wait until the next reading, up to ${interval} seconds and the reading's own time later, starts one again.`,
      ),
  ];
}

/**
 * Approval disclosure lines required by Constitution I & ADR 0042 D3/D4/D10: states where the
 * copy-control key lives, what it reaches, who can exceed recipe limits, that version 1 kept-pool
 * autoscaling saves no money, and every approved policy bound + dated pricing figure.
 */
export function autoscaleApprovalDetails(
  plan: Pick<
    DeployPlan,
    "app" | "environment" | "target" | "servers" | "cost" | "scaling" | "processes"
  >,
  options: { timerIntervalSec?: number; nowIso?: string } = {},
): string[] {
  const policy = plan.scaling?.autoscale;
  const workerPolicy = plan.scaling?.workerAutoscale;
  if (policy === undefined && workerPolicy === undefined) return [];
  const interval = options.timerIntervalSec ?? AUTOSCALE_DEFAULT_TIMER_INTERVAL_SEC;
  const workerLines = workerApprovalDetails(plan, interval, options.nowIso);
  const destructive =
    "Destructive scale-in enabled (`allowScaleInRemoval: true`): this approval requires destructive confirmation (`allowDestroy`) with the typed phrase.";
  const disclosure = autoscaleCredentialDisclosure(
    plan.scaling?.pool !== undefined,
    poolPlace(plan.scaling?.pool?.provider),
  );
  if (policy === undefined) {
    return [disclosure, ...workerLines, ...(allowsScaleIn(plan) ? [destructive] : [])];
  }
  const { pricing } = autoscalePricingOf(plan, options.nowIso);
  const triggersSummary = policy.triggers
    .map(
      (t) => `${t.metric} > ${t.scaleOutAbove}% / < ${t.scaleInBelow}% for ${t.sustainedSeconds}s`,
    )
    .join("; ");
  const priceSummary =
    pricing.billing === "kept"
      ? `kept pool ${pricing.monthlyTotal.toFixed(2)} ${pricing.currency}/mo (${pricing.provider}/${pricing.serverType}, as of ${pricing.asOf})`
      : `${pricing.unitMonthlyCost.toFixed(2)} ${pricing.currency}/copy/mo + ${pricing.fixedMonthlyCost.toFixed(2)} fixed (${pricing.provider}/${pricing.serverType}, as of ${pricing.asOf})${policy.poolMode === "on-demand" ? convertedCostNote(plan, pricing.currency) : ""}`;
  const lines = [
    disclosure,
    ...(policy.billing === "kept" ? [AUTOSCALE_V1_NO_SAVINGS_NOTICE] : []),
    `Autoscaler bounds for ${policy.app} (${policy.environment}) on server "${APP_SERVER}": minCopies=${policy.minCopies}, maxCopies=${policy.maxCopies}, statelessCopies=[${policy.statelessCopies.join(", ")}], triggers=[${triggersSummary}], cooldownSeconds=${policy.cooldownSeconds}s, monthlyBudgetCap=${policy.monthlyBudgetCap.amount} ${policy.monthlyBudgetCap.currency}/mo, allowScaleInRemoval=${policy.allowScaleInRemoval}, timerInterval=${interval}s, pricing=${priceSummary}.`,
  ];
  if (usesProviderBalancerGate(plan)) {
    lines.push(
      `Provider load balancer gate and fail-open self-start (ADR 0042): each kept web copy answers the balancer's health check ${balancerCheck(plan) === "own" ? `on its gate port (${APP_COPY_HEALTH_GATE_PORT}, reachable only by the balancer)` : `on a path of OpsCrew's own (${BALANCER_CHECK_PATH})`} with no provider API key on any server. If a kept copy has not heard from the autoscaler on "${APP_SERVER}" for ${COPY_SELF_START_SILENCE_SEC / 60} minutes, its self-start timer starts this app's web service on the release it holds and opens its gate (within the approved copies and monthly budget cap). It does not self-start while the app is held, stopped, closed, locked, paused, or in a canary, and it never stops anything by itself.`,
    );
  }
  lines.push(...workerLines);
  if (allowsScaleIn(plan)) lines.push(destructive);
  return lines;
}

/** True when the recipe may stop a web copy or a worker's copy, which its approval must confirm. */
function allowsScaleIn(plan: Pick<DeployPlan, "scaling">): boolean {
  return (
    plan.scaling?.autoscale?.allowScaleInRemoval === true ||
    plan.scaling?.workerAutoscale?.workers.some((w) => w.allowScaleInRemoval) === true
  );
}

/**
 * The servers that need the copy command: the web copies (as before), then each server of a scaled
 * worker's copies with the workers it may control there. A server the pool creates isn't among
 * them: it starts with the command and the key, and nobody else can log in there (100).
 */
export function controlledCopies(
  plan: Pick<DeployPlan, "scaling">,
): { name: string; workers?: string[] }[] {
  const { autoscale, workerAutoscale } = plan.scaling ?? {};
  const workersOn = new Map<string, string[]>();
  if (workerAutoscale?.poolMode !== "on-demand") {
    for (const { worker, copies } of workerAutoscale?.workers ?? []) {
      for (const name of copies) workersOn.set(name, [...(workersOn.get(name) ?? []), worker]);
    }
  }
  const web = autoscale?.poolMode === "on-demand" ? [] : (autoscale?.statelessCopies ?? []);
  return [
    ...web.map((name) => ({ name })),
    ...[...workersOn].map(([name, workers]) => ({ name, workers })),
  ];
}

/** Where `plan` has its workers, scaled or not, for a controller that is installed or removed. */
export function planCopiesOf(plan: Pick<DeployPlan, "servers" | "processes">): PlanCopies {
  return {
    servers: (plan.servers ?? []).map((server) => server.name),
    workers: Object.fromEntries(
      plan.processes.workers
        .filter((worker) => worker.enabled)
        .map((worker) => [worker.name, [...(worker.servers ?? [])]]),
    ),
  };
}

/** What the program that makes the pool's servers needs besides the plan. */
export interface PoolInputs extends CreatedServerInputs {
  /** The pool's own id (`../shared/pool-id`). */
  poolId: string;
  /**
   * Whether the provider's API has prices, which only the API tells (`ServerPoolApi.hourlyPrice`).
   * Left out, it counts as having them: a create whose price then can't be read is refused.
   */
  apiPrices?: boolean | undefined;
}

/**
 * The servers the plan's pool may have, for the program on `app` that makes and deletes them (100);
 * undefined without a pool.
 */
export function desiredPoolOf(plan: DeployPlan, inputs: PoolInputs): DesiredPool | undefined {
  const pool = plan.scaling?.pool;
  const created = createdServersOf(plan, inputs);
  if (pool === undefined || created === undefined) return undefined;
  const { billing } = cloudProvider(pool.provider).offering;
  return {
    poolId: inputs.poolId,
    provider: pool.provider,
    location: pool.location,
    startedHours: billing.model !== "hourly" || billing.counts === "started-hour",
    apiPrices: inputs.apiPrices ?? true,
    slots: poolServers(plan).map(({ name, serverType, hourlyPrice: { amount, currency } }) => ({
      name,
      serverType,
      hourlyPrice: { amount, currency },
    })),
    created,
  };
}

/**
 * Converts `plan.scaling.autoscale` + WireGuard copy addresses + pinned host keys into
 * {@link DesiredAutoscale} for `planAutoscale` / `planHost`. A copy on demand has the address the
 * plan keeps for its server, which may not exist yet, and no pinned host key: `app` takes that over
 * the private network at the server's first answer.
 */
export function desiredAutoscaleOf(
  plan: DeployPlan,
  options: {
    copyKeySha256: string;
    hostKeys?: Readonly<Record<string, readonly string[]>>;
    sshPorts?: Readonly<Record<string, number>>;
    timerIntervalSec?: number;
    nodeImage?: string;
    nowIso?: string;
    /** Needed for a plan with a pool. */
    pool?: PoolInputs;
  },
): DesiredAutoscale | undefined {
  const policy = plan.scaling?.autoscale;
  const workerPolicy = plan.scaling?.workerAutoscale;
  const members = [...(plan.network?.members ?? []), ...(plan.scaling?.pool?.slots ?? [])];
  const copyOf = (name: string): DesiredWebAutoscale["copies"][number] => {
    const member = members.find((m) => m.name === name);
    if (member === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Cannot configure autoscaling: copy server "${name}" has no private WireGuard address in opscrew/plan.yaml. Nothing was changed.`,
        {
          hint: "Run `opscrew provision` so the private WireGuard network assigns addresses to every copy server, then configure autoscaling.",
        },
      );
    }
    const sshPort = options.sshPorts?.[name] ?? 22;
    const hostKey = knownHostLineForAddress(member.address, sshPort, options.hostKeys?.[name]);
    return {
      name,
      address: member.address,
      sshPort,
      ...(hostKey !== undefined ? { hostKey } : {}),
    };
  };
  if (plan.scaling?.pool !== undefined && options.pool === undefined) {
    throw new Error("A plan with a pool needs what its servers start with.");
  }
  const pool = options.pool === undefined ? undefined : desiredPoolOf(plan, options.pool);
  const common = {
    copyKeySha256: options.copyKeySha256,
    timerIntervalSec: options.timerIntervalSec ?? AUTOSCALE_DEFAULT_TIMER_INTERVAL_SEC,
    nodeImage: options.nodeImage ?? IMAGES.nodeAlpine.ref,
    planCopies: planCopiesOf(plan),
    ...(pool === undefined ? {} : { pool }),
  };
  const workers =
    workerPolicy === undefined
      ? undefined
      : desiredWorkersOf(plan, workerPolicy, copyOf, options.nowIso);
  if (policy === undefined) {
    if (workers === undefined) return undefined;
    return {
      environment: plan.environment?.name ?? "prod",
      server: APP_SERVER,
      ...common,
      workers,
    };
  }
  const { pricing } = autoscalePricingOf(plan, options.nowIso);
  const copies = policy.statelessCopies.map(copyOf);

  const triggers: DesiredWebAutoscale["triggers"] = [];
  for (const t of policy.triggers) {
    triggers.push({
      metric: t.metric,
      scaleOutAbove: t.scaleOutAbove,
      scaleInBelow: t.scaleInBelow,
      sustainedSeconds: t.sustainedSeconds,
    });
  }

  const primaryHost = plan.dns.domain;
  const providerGate = usesProviderBalancerGate(plan);
  const healthCheckPath = providerGate
    ? requireWebProcess(plan, "autoscaling").healthPath
    : (plan.app.healthPath ?? "/");
  const healthCheckIntervalSeconds = providerGate
    ? Math.max(5, Math.min(300, loadBalancerHealthIntervalSeconds(plan)))
    : Math.max(5, Math.min(300, plan.scaling?.loadBalancer?.healthCheckIntervalSeconds ?? 10));
  return {
    environment: policy.environment,
    server: APP_SERVER,
    ...(pool === undefined ? {} : { poolMode: "on-demand" as const }),
    billing: policy.billing,
    statelessCopies: [...policy.statelessCopies],
    minCopies: policy.minCopies,
    maxCopies: policy.maxCopies,
    cooldownSeconds: policy.cooldownSeconds,
    triggers,
    monthlyBudgetCap: {
      amount: policy.monthlyBudgetCap.amount,
      currency: policy.monthlyBudgetCap.currency,
    },
    allowScaleInRemoval: policy.allowScaleInRemoval,
    pricing,
    copies,
    drainSeconds: 15,
    healthCheckPath,
    healthCheckIntervalSeconds,
    ...(providerGate
      ? {
          loadBalancerKind: "provider" as const,
          healthCheckRetries: LB_HEALTH_CHECK_RETRIES,
        }
      : {}),
    ...(plan.deploy.healthTimeoutSeconds === undefined
      ? {}
      : { healthTimeoutSeconds: plan.deploy.healthTimeoutSeconds }),
    ...(primaryHost !== undefined && primaryHost !== "" ? { primaryHost } : {}),
    ...common,
    ...(workers !== undefined ? { workers } : {}),
  };
}

/** The recipe's workers: the approved policy, its dated costs, and how each backlog command starts. */
function desiredWorkersOf(
  plan: DeployPlan,
  policy: DesiredWorkerScaling["policy"],
  copyOf: (name: string) => DesiredWorkerScaling["servers"][number],
  nowIso?: string,
): DesiredWorkerScaling {
  const { currency } = policy.monthlyBudgetCap;
  const total = poolCostOf(plan, currency, nowIso);
  return {
    policy,
    costs: { monthlyTotal: total.amount, workers: workerMonthlyCostsOf(plan), currency },
    costsAsOf: total.asOf,
    servers: [...new Set(policy.workers.flatMap((w) => w.copies))].map(copyOf),
    runs: policy.workers.map(({ worker, backlog }) => {
      const spec = plan.processes.workers.find((w) => w.name === worker);
      if (spec === undefined) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `Cannot configure autoscaling: worker "${worker}" is not in opscrew/plan.yaml. Nothing was changed.`,
        );
      }
      return {
        worker,
        graceSeconds: spec.stopGraceSeconds,
        ...oneOffStart(plan, backlog.command),
      };
    }),
  };
}

/**
 * Enforces {@link controllerInstallIssues} for `scaling.autoscale` across `app` and all copy
 * servers before any host plan is shown or applied.
 * @throws OpsCrewError `PHASE_PRECONDITION` listing every plain-English refusal when any check fails.
 */
export function requireValidAutoscaleInstall(
  plan: Pick<
    DeployPlan,
    | "app"
    | "target"
    | "services"
    | "servers"
    | "storage"
    | "move"
    | "environment"
    | "observability"
    | "scaling"
  > &
    Partial<Pick<DeployPlan, "processes" | "gameServer" | "companions">>,
  facts: ControllerInstallFacts,
): void {
  const issues = controllerInstallIssues(plan, facts);
  if (issues.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Cannot install the bounded autoscaling controller: ${issues.join(" ")} Nothing was changed.`,
    {
      hint: "Fix the isolation, budget, or alert-path precondition(s) above, then run provision again.",
    },
  );
}

/** Either policy the one controller runs on. */
const CONTROLLER_KEY = /\b(?:autoscale|workerAutoscale)\s*:/;

/**
 * True when the committed plan file (`HEAD:<planRelPath>`, falling back to on-disk) declares
 * `autoscale:` or `workerAutoscale:`. Mirrors {@link committedHasCrashLoop} so removing `scaling.autoscale` from
 * `opscrew/plan.yaml` still removes the controller and restores all stopped copies.
 */
export async function committedHasAutoscale(
  root: string,
  planPath: string,
  runner?: Pick<PhaseDeps["runner"], "run">,
): Promise<boolean> {
  const relPath = relative(root, planPath).replaceAll("\\", "/");
  if (runner !== undefined && relPath.length > 0 && !relPath.startsWith("..")) {
    try {
      const res = await runner.run("git", ["show", `HEAD:${relPath}`], { cwd: root });
      if (res.exitCode === 0 && res.stdout.trim().length > 0) {
        return CONTROLLER_KEY.test(res.stdout);
      }
    } catch {
      // Fall back to on-disk plan file when not inside a git checkout with HEAD.
    }
  }
  const onDisk = await readTextIfExists(planPath);
  return onDisk !== undefined && CONTROLLER_KEY.test(onDisk);
}

/**
 * True when the controller may be on the server though the plan no longer asks for it, by what is
 * here (`leftOnServer` asks the server): this computer recorded its approved recipe, which a commit
 * of the removal doesn't change, or the committed plan still has it ({@link committedHasAutoscale}).
 */
export async function hadAutoscaleController(
  deps: Pick<PhaseDeps, "paths" | "runner">,
): Promise<boolean> {
  return (
    (await readApprovedControllerHashes(deps.paths)).autoscale !== undefined ||
    (await committedHasAutoscale(deps.paths.root, deps.paths.files.plan, deps.runner))
  );
}

/**
 * Verifies that the environment's deploy workflow keeps `.controllers/start.sh` and respects
 * `.controllers/active-copies` (`opscrew-active-copies:`) before installing the autoscaler
 * (ADR 0042 Consequences). With scaled workers it must also print their lists for the copy servers
 * (feature 100). Checks `HEAD:<workflowPath>` first when inside git, and with it the scripts of
 * its long steps, which GitHub's size limit moves out of the workflow.
 */
export async function requireDeployWorkflowSupportsAutoscale(
  root: string,
  plan: DeployPlan,
  runner?: Pick<PhaseDeps["runner"], "run">,
): Promise<void> {
  const { path, committed, holds } = await readDeployWorkflow(root, plan, runner);
  const web = plan.scaling?.autoscale !== undefined;
  const workers = plan.scaling?.workerAutoscale !== undefined;
  const supported =
    ((!web && workers) || (holds(KEPT_START_SCRIPT) && holds(ACTIVE_COPIES_NOTICE_PREFIX))) &&
    (!workers || holds(ACTIVE_WORKERS_NOTICE_PREFIX));
  if (supported) return;
  const where = committed
    ? `The committed deploy workflow (${path})`
    : `The deploy workflow (${path})`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Cannot install the bounded autoscaling controller: ${where} does not support ${KEPT_START_SCRIPT} and ${!workers ? ".controllers/active-copies" : "the lists of copies and workers the controller stops"} yet. Nothing was changed.`,
    {
      hint: "Run `opscrew provision` and merge its pull request so the deploy workflow respects `.controllers/active-copies` (and `.controllers/active-workers`), then install the autoscaler.",
    },
  );
}

/**
 * Ensures the app's copy-control SSH keypair exists on `app` at `/srv/apps/<app>/.controllers/copy-control.key`
 * (mode `0600`, generated directly on `app` so the private key never leaves `app` or enters git/plans/logs)
 * and returns ONLY the public key line and its SHA-256 fingerprint (ADR 0042 D4).
 */
export async function ensureCopyControlKeyOnApp(
  remote: RemoteExec,
  app: string,
): Promise<{ publicKey: string; sha256: string }> {
  const keyPath = `/srv/apps/${app}/${COPY_CONTROL_PRIVATE_KEY_REL}`;
  const pubPath = `${keyPath}.pub`;
  const ctrlDir = `/srv/apps/${app}/.controllers`;
  const comment = `opscrew-copy-control:${app}`;
  const body = [
    "set -eu",
    `CTRL=${shellQuote(ctrlDir)}`,
    `KEY=${shellQuote(keyPath)}`,
    `PUB=${shellQuote(pubPath)}`,
    `COMMENT=${shellQuote(comment)}`,
    'if [ -L "$CTRL" ] || [ -L "$KEY" ] || [ -L "$PUB" ]; then echo "refusing symlink" >&2; exit 2; fi',
    'mkdir -p "$CTRL"',
    'if [ ! -f "$KEY" ]; then umask 077; ssh-keygen -q -t ed25519 -N "" -C "$COMMENT" -f "$KEY"; fi',
    'chmod 0600 "$KEY"',
    'if [ ! -f "$PUB" ]; then ssh-keygen -y -f "$KEY" > "$PUB"; fi',
    'chmod 0644 "$PUB"',
    'cat "$PUB"',
  ].join("\n");
  const res = await remote.run(`sh -c ${shellQuote(body)}`, { timeoutMs: 30_000 });
  if (res.exitCode !== 0 || res.stdout.trim() === "") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew could not read or create the copy-control SSH public key on the app server (exit ${res.exitCode}). Nothing was changed.`,
      { hint: "Verify SSH access as deploy on the app server and run provision again." },
    );
  }
  const publicKey = normalizeCopyControlPublicKey(res.stdout.trim());
  return { publicKey, sha256: copyControlPublicKeySha256(publicKey) };
}

/**
 * Read-only: the public half of the key {@link ensureCopyControlKeyOnApp} made on the app's server;
 * `undefined` before a run that applies made it.
 */
export async function readCopyControlKeyOnApp(
  remote: RemoteExec,
  app: string,
): Promise<{ publicKey: string; sha256: string } | undefined> {
  const pub = shellQuote(`/srv/apps/${app}/${COPY_CONTROL_PRIVATE_KEY_REL}.pub`);
  const res = await remote.run(
    `sh -c ${shellQuote(`if [ -f ${pub} ] && [ ! -L ${pub} ]; then cat ${pub}; fi`)}`,
    { timeoutMs: 15_000 },
  );
  if (res.exitCode !== 0 || res.stdout.trim() === "") return undefined;
  const publicKey = normalizeCopyControlPublicKey(res.stdout.trim());
  return { publicKey, sha256: copyControlPublicKeySha256(publicKey) };
}

/** Read-only probe checking whether a copy-control key exists in `authorized_keys` without forced command. */
export function buildCopyKeyMisplacedProbeCommand(): string {
  const body = [
    'ak="$(getent passwd deploy 2>/dev/null | cut -d: -f6)/.ssh/authorized_keys"',
    "misplaced=no",
    'if [ -f "$ak" ] && [ ! -L "$ak" ]; then',
    '  while IFS= read -r line || [ -n "$line" ]; do',
    '    case "$line" in',
    "      *opscrew-copy-control*)",
    '        case "$line" in',
    "          'restrict,command=\"/usr/local/sbin/opscrew-copy-control '*) ;;",
    "          *) misplaced=yes ;;",
    "        esac",
    "        ;;",
    "    esac",
    '  done < "$ak"',
    "fi",
    'echo "copy_key_misplaced:$misplaced"',
  ].join("\n");
  return `sh -c ${shellQuote(body)}`;
}

/** Read-only: whether `app`'s server has the controller's key, which stays there once it was made. */
function buildCopyKeyMadeProbeCommand(app: string): string {
  const key = shellQuote(`/srv/apps/${app}/${COPY_CONTROL_PRIVATE_KEY_REL}`);
  return `sh -c ${shellQuote(`if [ -f ${key} ]; then echo copy_key_made:yes; else echo copy_key_made:no; fi`)}`;
}

/**
 * Read-only: the apps whose copy-control key line a server has, one `copy_key:<app>` line each,
 * then `copy_keys:read`. A file that can't be read fails: it says nothing about the key.
 */
export function buildCopyKeysProbeCommand(): string {
  const body = [
    "set -eu",
    'h="$(getent passwd deploy | cut -d: -f6)" || h=',
    'ak="$h/.ssh/authorized_keys"',
    'if [ -n "$h" ] && [ -e "$ak" ]; then',
    '  keys="$(cat "$ak")"',
    `  printf '%s\\n' "$keys" | sed -n 's/^.*[[:space:]]${COPY_CONTROL_KEY_COMMENT}\\([a-z0-9][a-z0-9-]*\\)$/copy_key:\\1/p'`,
    "fi",
    "echo copy_keys:read",
  ].join("\n");
  return `sh -c ${shellQuote(body)}`;
}

/**
 * Takes the controller's key line off every server that runs no copies any more (T10014). Call it
 * only once the controller's new recipe is in place, or no controller is: until then the installed
 * one may still have a copy there to stop. A failure is said and never stops the run: the next
 * provision looks at every server again, so nothing has to be remembered.
 */
export async function removeLeftCopyKeys(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    command: string;
    phase: PhaseName;
    planOnly?: boolean | undefined;
  },
  copyShell: (server: string) => Promise<RemoteExec>,
  apply: HostAdapterApi["apply"],
): Promise<HostPlanOutcome[]> {
  const { app } = input.plan;
  const controlled = new Set([
    ...controlledCopies(input.plan).map((copy) => copy.name),
    ...(input.plan.scaling?.crashLoopRollback !== undefined ? appCopyServers(input.plan) : []),
  ]);
  const outcomes: HostPlanOutcome[] = [];
  for (const server of extraServers(input.plan).filter((name) => !controlled.has(name))) {
    try {
      const remote = await copyShell(server);
      const probe = await remote.run(buildCopyKeysProbeCommand(), { timeoutMs: 30_000 });
      if (probe.exitCode !== 0 || !/^copy_keys:read$/m.test(probe.stdout)) {
        throw new Error(`its SSH keys could not be read (exit ${probe.exitCode})`);
      }
      const keys = [...probe.stdout.matchAll(/^copy_key:(.+)$/gm)].map((match) => match[1]);
      if (!keys.includes(app.name)) continue;
      outcomes.push(
        await approveAndApplyHostPlan(deps, {
          plan: planCopyControl({
            app: app.name,
            enabled: false,
            currentPresent: true,
            // The command stays while another app's key runs it.
            removeScript: keys.every((name) => name === app.name),
          }),
          remote,
          apply,
          verifyLogin: async () => true,
          title: `Remove the scaling/rollback controller's key from server "${server}", which no longer runs copies of "${app.name}" that it manages`,
          server: `server "${server}"`,
          planOf: `copy-control on "${server}"`,
          upToDate: `Server "${server}" has no copy-control key for "${app.name}".`,
          command: input.command,
          phase: input.phase,
          ...(input.planOnly === true ? { planOnly: true } : {}),
          secrets: async () => ({}),
          applying: `Removing the scaling/rollback controller's key from server "${server}"`,
        }),
      );
    } catch (error) {
      deps.reporter.warn(
        `Server "${server}" may still accept the scaling/rollback controller's key, which can only start, stop, roll back, and read this app's copies there, and which nothing uses any more: ${deps.redactor.redact(error instanceof Error ? error.message : String(error))}. \`${input.command}\` tries again at its next run.`,
      );
    }
  }
  return outcomes;
}

async function defaultInspectServerContext(
  remote: RemoteExec,
  app: string,
  includeAutoscale: boolean,
  privilege: "root" | "docker",
  rootImage: string,
): Promise<AutoscaleServerContext> {
  const autoscaleFacts = includeAutoscale
    ? await inspectAutoscale(remote, privilege, rootImage)
    : undefined;
  const isoRes = await remote.run(buildCloudIsolationProbeCommand(app), { timeoutMs: 30_000 });
  if (isoRes.exitCode !== 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew could not inspect the server's isolation and alert-path state (exit ${isoRes.exitCode}). Nothing was changed.`,
      { hint: "Verify SSH access and run provision again." },
    );
  }
  const keyRes = await remote.run(buildCopyKeyMisplacedProbeCommand(), { timeoutMs: 15_000 });
  const misplaced = keyRes.exitCode === 0 && keyRes.stdout.includes("copy_key_misplaced:yes");
  return {
    ...parseCloudIsolationProbe(isoRes.stdout),
    copyKeyMisplaced: misplaced,
    ...(autoscaleFacts !== undefined ? { autoscaleFacts } : {}),
  };
}

/**
 * The keys `app` still holds for servers on demand whose key the plan doesn't have: a rotation of
 * the network's keys gave them up, so `app` makes others.
 */
function givenUpKeys(plan: DeployPlan, facts: AutoscaleFacts | undefined): string[] {
  const held = facts?.pool?.keys?.[plan.app.name] ?? {};
  return (plan.scaling?.pool?.slots ?? []).flatMap(({ name, publicKey }) => {
    const key = held[name];
    return publicKey === undefined && key !== undefined ? [key] : [];
  });
}

/**
 * The host plan with the pool's program alone, and with the `credential` that it uses when this
 * computer has one, and how it is approved and applied on `app`.
 */
function poolProgramStep(input: {
  deps: Pick<PhaseDeps, "paths">;
  plan: DeployPlan;
  desired: DesiredAutoscale;
  credential?: string | undefined;
  facts: AutoscaleFacts | undefined;
  remote: RemoteExec;
  apply: HostAdapterApi["apply"];
  command: string;
  phase: PhaseName;
}): { hostPlan: HostPlan; step: HostPlanStep } {
  const { deps, plan, desired, credential, facts, remote, apply, command, phase } = input;
  const { name } = plan.app;
  const { pool } = desired;
  const record = poolRecordOf(plan);
  const hostPlan = planAutoscale({ app: name, desired, facts, only: "pool", credential });
  const intro = autoscaleApprovalDetails(plan);
  return {
    hostPlan,
    step: {
      plan: hostPlan,
      remote,
      apply,
      verifyLogin: async () => true,
      title: `Install the program that creates servers on demand for "${name}"`,
      server: "the app server",
      planOf: "the servers on demand",
      upToDate: `The program that creates servers on demand for "${name}" is already up to date.`,
      ...(intro.length > 0 ? { intro } : {}),
      command,
      phase,
      confirmPhrase: autoscaleConfirmPhrase(plan),
      secrets: async (changes) => {
        // On record before the first server can be made, so that none is ever forgotten.
        if (record !== undefined && pool !== undefined) {
          await recordPool(deps.paths, record, pool.poolId);
        }
        return credential !== undefined && changes.some(({ id }) => id === "autoscale-pool")
          ? { controllerToken: credential }
          : {};
      },
      applying: `Installing the program that creates servers on demand for "${name}"`,
    },
  };
}

/**
 * What the approval of the pool's program adds: who can use the credential, when it goes to `app`
 * now; what a lost `app` leaves (ADR 0042, point 16); and the approvals that follow this one.
 */
function poolApprovalDetails(
  plan: DeployPlan,
  now: { credentialChanges: boolean; released: boolean; tried: boolean; command: string },
): string[] {
  const pool = plan.scaling?.pool;
  if (pool === undefined) return [];
  const servers = listText(poolServers(plan).map((server) => server.name));
  const { displayName } = cloudProvider(pool.provider);
  // The app's own servers take the new servers' keys, each by its own approval.
  const peers = pool.slots.every((slot) => slot.publicKey !== undefined)
    ? []
    : createdServerPeers(plan);
  const more = peers.length + (now.released ? 1 : 0);
  const following = [
    ...(peers.length === 0
      ? []
      : [
          `the private network of ${listText(peers)}, which learn${peers.length === 1 ? "s" : ""} the keys of these servers`,
        ]),
    ...(now.released
      ? [now.tried ? "the scaling itself" : "one server that is tried, with the scaling itself"]
      : []),
  ];
  return [
    ...(now.credentialChanges ? [poolCredentialDisclosure(poolPlace(pool.provider))] : []),
    `If app is lost, the program that deletes these servers is lost with it: those that exist then, of ${servers}, go on and cost money until \`opscrew provision\` or \`opscrew destroy\` runs with the token, or you delete them at ${displayName}.`,
    ...(more === 0
      ? []
      : [
          `${more === 1 ? "One more approval follows" : `Up to ${more} more approvals follow`} this one, for ${listText(following)}.`,
        ]),
    ...(now.released
      ? []
      : [
          `No server is made yet. After the next deploy, \`${now.command}\` asks for one more approval: it tries one server, and then turns the scaling on.`,
        ]),
  ];
}

/**
 * Runs `install`, which puts the pool's program on `app`. It has the new pool on record before the
 * apply, but `app` refuses the program when another computer installed a pool there meanwhile, with an
 * id of its own. Then this computer's record is what it was: with the new one every later run would stop.
 */
async function keepingRecord<T>(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  command: string,
  install: () => Promise<T>,
): Promise<T> {
  const before = await readPoolRecord(deps.paths);
  const putBack = await keepPoolRecord(deps.paths);
  try {
    return await install();
  } catch (error) {
    if (!(error instanceof HostApplyError) || !/The pool on app has the id /.test(error.message)) {
      throw error;
    }
    await putBack();
    const hint = [
      before?.poolId === undefined
        ? `Run \`${command}\` again: it takes the pool's id from app.`
        : `Run \`${command}\` again: it says how to go on, as this computer has another pool on record.`,
      ...(error.applied.includes("autoscale-pool") ? [otherPoolTokenHint(plan)] : []),
    ].join(" ");
    const { code, message, applied, notes } = error;
    throw new HostApplyError(code, message, applied, { hint, cause: error, notes });
  }
}

/** `error` of the controller's host plan, with what may be left when it stopped in the rehearsal. */
function stoppedInRehearsal(
  error: unknown,
  input: { plan: DeployPlan; desired: DesiredAutoscale; hostPlan: HostPlan; command: string },
): unknown {
  if (!(error instanceof HostApplyError)) return error;
  const changes = input.hostPlan.steps.filter((step) => step.state === "change");
  const stoppedAt = changes.find((step) => !error.applied.includes(step.id));
  if (stoppedAt?.id !== "pool-rehearsal") return error;
  const names = (rehearsalOf(input.desired)?.servers ?? []).map((server) => server.name);
  return rehearsalError(error, { plan: input.plan, names, command: input.command });
}

/**
 * Has `app` make new private network keys for the servers on demand whose key `plan` doesn't have
 * (`opscrew rotate network`), with first-boot files that hold them and the plan's keys of the app's
 * own servers. A server made before can't take another key, so `stop` runs in between: once the
 * host plan is approved, right before it is applied. Returns the servers' keys, or undefined when
 * no program is installed that could have made a server.
 * @throws OpsCrewError `PHASE_PRECONDITION` when `app` can't be reached or has no key for one of them.
 */
export async function renewCreatedServerKeys(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    services: Pick<ProvisionServices, "remote">;
    command: string;
    phase: PhaseName;
    stop: (remote: RemoteExec) => Promise<void>;
    host?: AutoscaleHostOverrides | undefined;
  },
): Promise<{ keys: Readonly<Record<string, string>>; outcome: HostPlanOutcome } | undefined> {
  const { plan, command, phase, host } = input;
  const { name } = plan.app;
  const remote = await (host?.appRemote?.() ?? deployShell(deps, plan, input.services));
  if (remote === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew could not connect to the app's server over SSH, which makes the keys of its servers on demand. No server was changed.",
      { hint: `Run \`${command}\` again once the server is reachable over SSH.` },
    );
  }
  const rootImage = IMAGES.caddy.ref;
  const read = async () =>
    host?.inspectApp === undefined
      ? await inspectAutoscale(remote, "docker", rootImage)
      : (await host.inspectApp(remote, name)).autoscaleFacts;
  const facts = await read();
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect the program for servers on demand (read-only)",
    target: APP_SERVER,
    decision: "allow",
  });
  if (Object.keys(facts?.pool?.keys?.[name] ?? {}).length === 0) return undefined;
  const onApp = facts?.pool?.recipes?.[name]?.poolId;
  const poolId = await poolIdOf(deps, { plan, onApp, command });
  const copyKey = await (host?.ensureCopyKey ?? ensureCopyControlKeyOnApp)(remote, name);
  const desired = desiredAutoscaleOf(plan, {
    copyKeySha256: copyKey.sha256,
    pool: {
      poolId,
      copyPublicKey: copyKey.publicKey,
      endpoints: await publicEndpoints(deps, plan),
      retiredKeys: givenUpKeys(plan, facts),
    },
  });
  if (desired === undefined) return undefined;
  const baseApply = host?.apply ?? applyHostPlan;
  const { step } = poolProgramStep({
    deps,
    plan,
    desired,
    facts,
    remote,
    apply: (r, p, options) => baseApply(r, p, { ...options, rootImage }),
    command,
    phase,
  });
  const approval = await approveHostPlan(deps, step);
  await input.stop(remote);
  const outcome = await keepingRecord(deps, plan, command, () =>
    applyApprovedHostPlan(deps, step, approval),
  );
  const keys = (await read())?.pool?.keys?.[name] ?? {};
  requireCreatedServerKeys(plan, keys, command);
  return { keys, outcome };
}

/**
 * Installs, updates, or removes the bounded autoscaling controller (`scaling.autoscale`) on `app`
 * and `opscrew-copy-control` on every server in `statelessCopies` via SHA-256 hash-approved host
 * plans (ADR 0042 Follow-up PR 6).
 *
 * Works uniformly for cloud VPS pools and multi-server own-server pools after the private
 * WireGuard network is live.
 */
export async function applyAutoscaleController(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    services: Pick<ProvisionServices, "remote" | "own" | "serverPool">;
    phase: PhaseName;
    command: string;
    /** The pool's credential and project, when the run looked at them before (default: now). */
    pool?: PreparedPool | undefined;
    /** What the user does next for the scaling, for the end of the run (default: said at once). */
    next?: string[];
    planOnly?: boolean;
    /** With `planOnly`: why its plan can't be shown yet is kept here for the run's result. */
    later?: LaterPlan[];
    hadAutoscale?: boolean;
    /** When true, skip `removeLeftCopyKeys` here because `applyMultiServerCrashLoop` runs it once after both controllers finish. */
    deferLeftCopyKeys?: boolean;
    serverReach?: readonly ServerReach[];
    /**
     * How the app's servers learn the keys of those the pool creates (100); needed with a pool, but
     * not with `planOnly`.
     */
    link?: CreatedServersLink;
    host?: AutoscaleHostOverrides;
  },
): Promise<HostPlanOutcome[]> {
  const { plan } = input;
  if (!onOneServer(plan.target.provider)) return [];
  const policy = plan.scaling?.autoscale;
  const workerPolicy = plan.scaling?.workerAutoscale;
  const enabled = policy !== undefined || workerPolicy !== undefined;
  const hadAutoscale =
    enabled ||
    input.host?.inspectApp !== undefined ||
    (input.hadAutoscale ?? (await hadAutoscaleController(deps)));
  // A server can still have the controller's key from an earlier run or version, in an app with
  // extra servers.
  if (!enabled && !hadAutoscale && extraServers(plan).length === 0) return [];

  if (enabled) {
    await requireDeployWorkflowSupportsAutoscale(deps.paths.root, plan, deps.runner);
  }

  const appRemote =
    input.host?.appRemote !== undefined
      ? await input.host.appRemote()
      : await deployShell(deps, plan, input.services);
  if (!hadAutoscale) {
    const made = await appRemote?.run(buildCopyKeyMadeProbeCommand(plan.app.name), {
      timeoutMs: 15_000,
    });
    if (made === undefined || !/^copy_key_made:yes$/m.test(made.stdout)) return [];
  }
  if (appRemote === undefined) {
    if (input.planOnly === true) {
      follows(deps, input.later, {
        plan: "the autoscaling controller's host plans",
        why: "The server does not exist yet, so the bounded autoscaling controller host plan will be shown and approved once the server is created.",
      });
      // The credential of its servers on demand waits for no server.
      if (enabled) {
        await preparePool(deps, {
          plan,
          command: input.command,
          remote: async () => undefined,
          pool: input.services.serverPool,
        });
      }
      return [];
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew could not connect to the app server over SSH to configure the bounded autoscaling controller. Nothing was changed.",
      { hint: `Run \`${input.command}\` again once the server is reachable over SSH.` },
    );
  }

  const rootImage = IMAGES.caddy.ref;
  const inspectApp =
    input.host?.inspectApp ??
    ((r: RemoteExec, app: string) =>
      defaultInspectServerContext(r, app, true, "docker", rootImage));
  const appCtx = await inspectApp(appRemote, plan.app.name);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect server isolation, alert path, and autoscaling controller state (read-only)",
    target: APP_SERVER,
    decision: "allow",
  });

  const baseApply = input.host?.apply ?? input.services.own?.host?.apply ?? applyHostPlan;
  const phrase = autoscaleConfirmPhrase(plan);
  const outcomes: HostPlanOutcome[] = [];
  const apply: HostAdapterApi["apply"] = (r, p, opts) => baseApply(r, p, { ...opts, rootImage });
  const copyShell = async (server: string) =>
    input.host?.copyRemote !== undefined
      ? await input.host.copyRemote(server)
      : (await loginShell(deps, plan, server, input.services)).remote;

  // The credential an earlier version could put on `app`, where no program ever used it.
  const { pool: poolFacts } = appCtx.autoscaleFacts ?? {};
  const unused =
    plan.scaling?.pool === undefined &&
    poolFacts?.tokens?.includes(plan.app.name) === true &&
    // With one of these a removal was cut off, which goes on by itself (`pool-removal.ts`).
    poolFacts.recipes?.[plan.app.name] === undefined &&
    poolFacts.sets?.includes(plan.app.name) !== true &&
    !hasPoolProgram(appCtx.autoscaleFacts, plan.app.name)
      ? planPoolRemoval({ app: plan.app.name, facts: appCtx.autoscaleFacts })
      : undefined;
  if (unused !== undefined) {
    outcomes.push(
      await approveAndApplyHostPlan(deps, {
        plan: unused,
        remote: appRemote,
        apply,
        verifyLogin: async () => true,
        title: `Delete the unused controller token of "${plan.app.name}"`,
        server: "the app server",
        planOf: "the unused controller token",
        upToDate: `"${plan.app.name}" has no unused controller token.`,
        command: input.command,
        phase: input.phase,
        ...(input.planOnly === true ? { planOnly: true } : {}),
        secrets: async () => ({}),
        applying: `Deleting the unused controller token of "${plan.app.name}"`,
      }),
    );
  }

  const installed = appCtx.autoscaleFacts?.instances.some(
    (item) =>
      item.app === plan.app.name &&
      (item.dropIn !== null || item.recipe !== null || item.timer.enabled || item.timer.active),
  );
  /** Takes the controller away that is installed, with the reason for people when it comes back later. */
  const removeController = async (why?: string) => {
    const outcome = await approveAndApplyHostPlan(deps, {
      plan: planAutoscale({
        app: plan.app.name,
        remove: true,
        facts: appCtx.autoscaleFacts,
        planCopies: planCopiesOf(plan),
      }),
      remote: appRemote,
      apply,
      verifyLogin: async () => true,
      title: `Remove bounded autoscaling controller for "${plan.app.name}"`,
      server: "the app server",
      planOf: "the bounded autoscaling controller",
      upToDate: `No bounded autoscaling controller is installed for "${plan.app.name}".`,
      ...(why === undefined ? {} : { intro: [why] }),
      command: input.command,
      phase: input.phase,
      // Removal starts stopped copies and restores upstreams; it destroys nothing (ADR 0042 D10).
      confirmPhrase: phrase,
      ...(input.planOnly === true ? { planOnly: true } : {}),
      secrets: async () => ({}),
      applying: `Removing bounded autoscaling controller for "${plan.app.name}"`,
    });
    if (outcome.applied) await clearApprovedControllerHash(deps.paths, "autoscale");
    outcomes.push(outcome);
    return outcome;
  };

  if (!enabled) {
    if (!installed) {
      // Nothing to remove: forget the recorded recipe, so later runs don't look for it again.
      if (input.planOnly !== true) await clearApprovedControllerHash(deps.paths, "autoscale");
      if (input.deferLeftCopyKeys === true) return outcomes;
      return [...outcomes, ...(await removeLeftCopyKeys(deps, input, copyShell, apply))];
    }
    const outcome = await removeController();
    if (input.deferLeftCopyKeys !== true && (outcome.applied || input.planOnly === true)) {
      outcomes.push(...(await removeLeftCopyKeys(deps, input, copyShell, apply)));
    }
    return outcomes;
  }

  // `app` may have answered only now, or its pool may have gone meanwhile, so the id is another one.
  const onApp = poolFacts?.recipes?.[plan.app.name]?.poolId;
  const poolId =
    plan.scaling?.pool === undefined
      ? undefined
      : await poolIdOf(deps, { plan, onApp, command: input.command });
  const prepared =
    input.pool?.poolId === poolId
      ? input.pool
      : await preparePool(deps, {
          plan,
          command: input.command,
          remote: async () => appRemote,
          pool: input.services.serverPool,
        });
  // Only root on `app` sees whether its token is there, so this is known no sooner.
  if (
    prepared !== undefined &&
    prepared.credential === undefined &&
    appCtx.autoscaleFacts?.pool?.tokens?.includes(plan.app.name) !== true
  ) {
    throw missingPoolCredential(plan, prepared.access, input.command);
  }

  const copies = controlledCopies(plan);
  // Inspect every declared copy server so isolation holds across the WHOLE pool (ADR 0042 D4).
  const copyRemotes = new Map<string, RemoteExec>();
  const allOtherApps = new Set<string>(appCtx.otherApps);
  let sharedWithPreviews = appCtx.sharedWithPreviews;
  let otherAppRunner = appCtx.otherAppRunner;
  let copyKeyMisplaced = appCtx.copyKeyMisplaced;

  for (const { name: copyServer } of copies) {
    const copyRemote = await copyShell(copyServer);
    copyRemotes.set(copyServer, copyRemote);

    const extra = plan.servers?.find((s) => s.name === copyServer);
    const copyPrivilege: "root" | "docker" = extra?.target.provider === "own" ? "root" : "docker";
    const inspectCopy =
      input.host?.inspectCopy ??
      ((r: RemoteExec, app: string) =>
        defaultInspectServerContext(r, app, false, copyPrivilege, rootImage));
    const copyCtx = await inspectCopy(copyRemote, plan.app.name, copyServer);
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `inspect copy server "${copyServer}" isolation state (read-only)`,
      target: copyServer,
      decision: "allow",
    });
    for (const other of copyCtx.otherApps) allOtherApps.add(other);
    if (copyCtx.sharedWithPreviews) sharedWithPreviews = true;
    if (copyCtx.otherAppRunner) otherAppRunner = true;
    if (copyCtx.copyKeyMisplaced) copyKeyMisplaced = true;
  }

  const currency = (policy ?? workerPolicy)?.monthlyBudgetCap.currency ?? "EUR";
  const fullPoolMonthlyCost =
    policy !== undefined
      ? autoscalePricingOf(plan).fullPoolMonthlyCost
      : { amount: poolCostOf(plan, currency).amount, currency };
  requireValidAutoscaleInstall(plan, {
    ...(policy !== undefined ? { autoscale: policy } : {}),
    ...(workerPolicy !== undefined
      ? { workerAutoscale: workerPolicy, workerMonthlyCosts: workerMonthlyCostsOf(plan) }
      : {}),
    otherApps: [...allOtherApps],
    sharedWithPreviews,
    otherAppRunner,
    copyKeyMisplaced,
    hasAlertPath: appCtx.hasAlertPath,
    fullPoolMonthlyCost,
    // Just now, or before the credential that `app` has was put there.
    ...(prepared === undefined ? {} : { controllerTokenProbed: true }),
  });

  // Ensure copy-control SSH keypair on `app` (private key never leaves `app`).
  // A `--plan-only` run only reads it: the key is made on the server, by a run that applies.
  const ensureKey: (
    remote: RemoteExec,
    app: string,
  ) => Promise<{ publicKey: string; sha256: string } | undefined> =
    input.host?.ensureCopyKey ??
    (input.planOnly === true ? readCopyControlKeyOnApp : ensureCopyControlKeyOnApp);
  const copyKey = await ensureKey(appRemote, plan.app.name);
  if (copyKey === undefined) {
    follows(deps, input.later, {
      plan: "the autoscaling controller's host plans",
      why: `The autoscaling controller's host plans follow once its SSH key is on the app's server: \`${input.command}\` makes the key there, then shows each plan and asks for its approval separately.`,
    });
    return outcomes;
  }

  // Install `opscrew-copy-control` + forced-command key on every copy server; a worker's names
  // the only workers the key can control there. A worker that the key line named until now and the
  // plan no longer has there is stopped first: afterwards the controller has no way to.
  const planned = Object.entries(planCopiesOf(plan).workers);
  // Once a server's key changed, the earlier controller can't reach every copy of those workers.
  const stillEarlier = (error: unknown): never => {
    const dropped = [...new Set(outcomes.flatMap((outcome) => outcome.droppedWorkers ?? []))];
    if (dropped.length > 0) {
      deps.reporter.warn(
        `The servers' keys already follow the new plan, so ${listText(dropped)} ${dropped.length === 1 ? "doesn't" : "don't"} scale until \`${input.command}\` finishes: run it again.`,
      );
    }
    throw error;
  };
  const providerGate = usesProviderBalancerGate(plan);
  for (const { name: copyServer, workers } of copies) {
    const copyRemote = copyRemotes.get(copyServer);
    if (copyRemote === undefined) continue;
    const memberAddress =
      providerGate && workers === undefined
        ? plan.network?.members.find((m) => m.name === copyServer)?.address
        : undefined;
    // The planner doesn't know what is on the server: the step's own check does, so nobody
    // approves again what changes nothing.
    const copyPlan: HostPlan = await settleHostPlan(
      copyRemote,
      planCopyControl({
        app: plan.app.name,
        enabled: true,
        publicKey: copyKey.publicKey,
        ...(plan.scaling?.crashLoopRollback !== undefined ? { rollback: true } : {}),
        ...(workers !== undefined ? { workers } : {}),
        ...(plan.scaling?.crashLoopRollback !== undefined &&
        providerGate &&
        (plan.app.servers ?? []).includes(copyServer)
          ? { gate: true }
          : {}),
        ...(memberAddress !== undefined
          ? {
              selfStart: {
                proxyAddress: memberAddress,
                healthCheckPath: requireWebProcess(plan, "autoscaling").healthPath,
                ...(plan.dns.domain !== undefined && plan.dns.domain !== ""
                  ? { primaryHost: plan.dns.domain }
                  : {}),
                ...(plan.deploy.healthTimeoutSeconds !== undefined
                  ? { healthTimeoutSeconds: plan.deploy.healthTimeoutSeconds }
                  : {}),
              },
            }
          : {}),
        planWorkers: planned.filter(([, on]) => on.includes(copyServer)).map(([name]) => name),
      }),
      { rootImage },
    );
    const copyOutcome = await approveAndApplyHostPlan(deps, {
      plan: copyPlan,
      remote: copyRemote,
      apply,
      verifyLogin: async () => true,
      title:
        memberAddress !== undefined
          ? `Install copy-control command and 10-minute fail-open self-start timer on server "${copyServer}" for "${plan.app.name}"`
          : `Install copy-control command on server "${copyServer}" for "${plan.app.name}"`,
      server: `server "${copyServer}"`,
      planOf: `copy-control on "${copyServer}"`,
      upToDate: `Copy-control on server "${copyServer}" for "${plan.app.name}" is already up to date.`,
      command: input.command,
      phase: input.phase,
      ...(input.planOnly === true ? { planOnly: true } : {}),
      secrets: async () => ({}),
      applying:
        memberAddress !== undefined
          ? `Installing copy-control and 10-minute self-start timer on server "${copyServer}"`
          : `Installing copy-control on server "${copyServer}"`,
    }).catch(stillEarlier);
    outcomes.push(copyOutcome);
  }

  // Build pinned host keys map from serverReach (if provided).
  const hostKeys: Record<string, readonly string[]> = {};
  for (const reach of input.serverReach ?? []) {
    hostKeys[reach.name] = reach.knownHosts
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  const desired = desiredAutoscaleOf(plan, {
    copyKeySha256: copyKey.sha256,
    hostKeys,
    ...(poolId === undefined
      ? {}
      : {
          pool: {
            poolId,
            copyPublicKey: copyKey.publicKey,
            endpoints: await publicEndpoints(deps, plan),
            retiredKeys: givenUpKeys(plan, appCtx.autoscaleFacts),
          },
        }),
  });
  if (desired === undefined) return outcomes;

  // Never over servers that this computer still knows of and the plan doesn't have.
  const poolRecord = poolRecordOf(plan);
  await requireNoLeftPool(deps, plan, {
    why: "it doesn't change the scaling",
    again: input.command,
  });
  const intro = autoscaleApprovalDetails(plan);
  let facts = appCtx.autoscaleFacts;
  if (desired.pool !== undefined) {
    const { link } = input;
    if (link === undefined && input.planOnly !== true) {
      throw new Error("A pool needs the app's servers to link to.");
    }
    // The controller of an earlier plan scales copies that this one doesn't have, and it could ask the
    // new program for a server that nobody tried.
    if (installed && !hasPoolRelease(facts, plan.app.name)) {
      await removeController(
        `${plan.app.name}'s copies run on servers on demand from now on, and the controller that is installed can't scale those. The new one comes after the next deploy, when \`${input.command}\` runs again and has tried a server. Until then scaling is off: the copies that the plan has on servers that stay all run.`,
      );
    }
    // The program first, on its own: it makes the servers' keys on `app`, and the app's servers
    // learn those before anything can ask for the first server.
    const { hostPlan, step } = poolProgramStep({
      deps,
      plan,
      desired,
      credential: prepared?.credential,
      facts,
      remote: appRemote,
      apply,
      command: input.command,
      phase: input.phase,
    });
    // The planner doesn't know which credential `app` has: the step's own check does.
    const poolPlan =
      prepared?.credential === undefined
        ? hostPlan
        : await settleHostPlan(appRemote, hostPlan, { rootImage });
    const credentialChanges = poolPlan.steps.some(
      ({ id, state }) => id === "autoscale-pool" && state === "change",
    );
    if (prepared?.api !== undefined && credentialChanges) {
      const program = await askBeforeToken(deps, plan, prepared.access, appRemote, input.command);
      await requireListsServers(plan, prepared.access, prepared.api, program, input.command);
    }
    const changes = poolPlan.steps.some(({ state }) => state === "change");
    const released = hasPoolRelease(facts, plan.app.name);
    const tried = poolRehearsed(facts, plan.app.name, desired.pool);
    const unlisted =
      prepared === undefined || hasPoolProgram(facts, plan.app.name)
        ? undefined
        : await unlistedServersText(deps, input, prepared);
    outcomes.push(
      await keepingRecord(deps, plan, input.command, () =>
        approveAndApplyHostPlan(deps, {
          ...step,
          plan: poolPlan,
          ...(changes
            ? {
                intro: [
                  ...(unlisted === undefined ? [] : [unlisted]),
                  ...intro,
                  ...poolApprovalDetails(plan, {
                    credentialChanges,
                    released,
                    tried,
                    command: input.command,
                  }),
                ],
              }
            : {}),
          ...(input.planOnly === true ? { planOnly: true } : {}),
        }),
      ),
    );
    if (input.planOnly === true && changes) {
      follows(deps, input.later, {
        plan: "the host plans of the app's private network and of the scaling controller",
        why: "The host plans of the app's private network and of the scaling controller follow once this one is applied: they need the keys it makes on the app's server.",
      });
      return outcomes;
    }
    facts = (await inspectApp(appRemote, plan.app.name)).autoscaleFacts;
    if (link !== undefined && input.planOnly !== true) {
      // This computer may not have it, when another one installed the pool's program.
      if (poolRecord !== undefined) {
        await recordPool(deps.paths, poolRecord, desired.pool.poolId);
      }
      const text = poolRecipeText(plan.app.name, desired.environment, desired.pool);
      await recordApprovedControllerHash(deps.paths, "pool", sha256Hex(text));
      outcomes.push(
        ...(await linkCreatedServers(deps, {
          plan,
          keys: facts?.pool?.keys?.[plan.app.name] ?? {},
          link,
          command: input.command,
          phase: input.phase,
        })),
      );
    }
    if (!hasPoolRelease(facts, plan.app.name)) {
      // Without a release nothing asked this `app` for a server, so what is there is older than it.
      const before =
        prepared?.listed === undefined || prepared.listed.length === 0
          ? ""
          : ` ${prepared.access.provider.displayName} still has ${listText(prepared.listed.map(resourceText))} from before app was made anew: that run names them for your approval and deletes them first, and until then they cost money.`;
      const waits = `Servers on demand wait for a release of this plan: merge OpsCrew's pull request if it is open, and let it deploy. Then run \`${input.command}\` again: it tries one server on demand and then turns scaling on. Until then no server is made, and scaling is off.${before}`;
      if (input.planOnly === true)
        follows(deps, input.later, {
          plan: "the scaling controller's plan for servers on demand",
          why: waits,
        });
      else if (input.next !== undefined) input.next.push(waits);
      else deps.reporter.info(waits);
      return outcomes;
    }
  }

  const hostPlan = planAutoscale({
    app: plan.app.name,
    desired,
    facts,
    listed: prepared?.listed,
  });
  const autoscaleOutcome = await approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote: appRemote,
    apply,
    verifyLogin: async () => true,
    title: `Install bounded autoscaling controller for "${plan.app.name}"`,
    server: "the app server",
    planOf: "the bounded autoscaling controller",
    upToDate: `The bounded autoscaling controller for "${plan.app.name}" is already up to date.`,
    ...(intro.length > 0 ? { intro } : {}),
    command: input.command,
    phase: input.phase,
    // ADR 0042 D10: typed `<app>-<env>` + destructive allowDestroy ONLY when allowScaleInRemoval is true.
    confirmPhrase: phrase,
    ...(allowsScaleIn(plan) ? { allowDestroy: true } : {}),
    ...(input.planOnly === true ? { planOnly: true } : {}),
    secrets: async () => ({}),
    applying: `Installing bounded autoscaling controller for "${plan.app.name}"`,
  }).catch((error: unknown) =>
    stillEarlier(stoppedInRehearsal(error, { plan, desired, hostPlan, command: input.command })),
  );
  const inPlace =
    autoscaleOutcome.applied || hostPlan.steps.every((step) => step.state === "in-place");
  if (inPlace && input.planOnly !== true) {
    const recipeSha256 = sha256Hex(autoscaleRecipeText(plan.app.name, desired));
    await recordApprovedControllerHash(deps.paths, "autoscale", recipeSha256);
  }
  outcomes.push(autoscaleOutcome);
  if (input.deferLeftCopyKeys !== true && (inPlace || input.planOnly === true)) {
    outcomes.push(...(await removeLeftCopyKeys(deps, input, copyShell, apply)));
  }
  return outcomes;
}
