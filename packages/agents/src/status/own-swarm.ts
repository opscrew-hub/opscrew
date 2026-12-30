import { join } from "node:path";
import {
  inspectSwarmAddonState,
  inspectSwarmAutoscaleHost,
  inspectSwarmHost,
  swarmServiceVersions,
  swarmStackName,
  swarmStackState,
} from "@opscrew/connector-ssh-host";
import { recordAutoscaleAudit, type SwarmActionLogEntry } from "@opscrew/controllers";
import { errorText, isUserFacingError, writeFileAtomic } from "@opscrew/core";
import { appDir, renderSwarmScalerRecipe, swarmOneShots } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";
import {
  swarmAddonStatusLines,
  swarmAddonsOf,
  withSwarmOwners,
  withSwarmServices,
} from "../addons/swarm";
import { checkLeftOut } from "../check/settings";
import type { PhaseDeps } from "../context";
import {
  longRunning,
  readOwnSwarmPin,
  SWARM_SHOWS,
  SWARM_UNFINISHED,
  SWARM_UPDATES,
} from "../own/swarm";
import { oneShotResults } from "../own/swarm-stages";
import { hasDeployment, readValidJson } from "../shared";
import { connectOwnServer } from "../shared/own-server";
import { componentStatusLines } from "./components";
import { ownSwarmDeploysReport } from "./deploys";
import type { ComponentStatusOptions, ComponentStatusReport } from "./run";

const SWARM_ALERT_ACTIONS = new Set([
  "recipe-changed",
  "refused-state",
  "refused-budget",
  "refused-service",
  "refused-namespace",
  "refused-mode",
  "refused-bounds",
  "refused-docker",
]);

function stripCtrl(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal control characters from untrusted target text.
  return value.replace(/[\u0000-\u001f\u007f]/g, "");
}

const SwarmActionLogEntrySchema = z.object({
  at: z.string().min(1),
  controller: z.literal("swarm-autoscale"),
  recipeHash: z.string().regex(/^[0-9a-f]{64}$/),
  service: z.string().min(1).max(64).transform(stripCtrl),
  action: z.string().min(1).max(64).transform(stripCtrl),
  reason: z.string().max(500).transform(stripCtrl),
  holder: z.string().min(1).max(128).transform(stripCtrl),
  fromCopies: z.number().int().min(0).optional(),
  targetCopies: z.number().int().min(0).optional(),
});

const SeenSwarmAuditSchema = z.object({
  keys: z.array(z.string()).max(2000),
});

/** Parses append-only JSONL `actions.log` lines written by the Swarm scale-gate (FR-11329). */
export function parseSwarmActionsLog(raw: string): SwarmActionLogEntry[] {
  const entries: SwarmActionLogEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      const parsed = SwarmActionLogEntrySchema.safeParse(JSON.parse(trimmed));
      if (parsed.success) entries.push(parsed.data);
    } catch {
      // Skip malformed lines cleanly.
    }
  }
  return entries;
}

/**
 * Copies each new target-originated Swarm autoscaler `actions.log` entry into the user's audit
 * log once, deduplicated by `(at, holder, service, action)` in `.opscrew/swarm-autoscale-audit-seen.json`
 * (ADR 0042 D9, FR-11329).
 */
export async function ingestSwarmActionsAudit(
  deps: Pick<PhaseDeps, "paths" | "audit">,
  policy: { readonly app: string; readonly environment: string },
  entries: readonly SwarmActionLogEntry[],
): Promise<number> {
  if (entries.length === 0) return 0;
  const seenFile = join(
    deps.paths.stateDir,
    `swarm-autoscale-audit-seen-${policy.app}-${policy.environment}.json`,
  );
  const prior = await readValidJson(seenFile, SeenSwarmAuditSchema);
  const seen = new Set(prior?.keys ?? []);
  let added = 0;
  for (const entry of entries) {
    const key = `${entry.at}|${entry.holder}|${entry.service}|${entry.action}`;
    if (seen.has(key)) continue;
    await recordAutoscaleAudit(
      deps.audit,
      policy,
      { action: entry.action, reason: `[${entry.service}] ${entry.reason}` },
      {
        origin: "target",
        at: entry.at,
        holder: entry.holder,
        recipeHash: entry.recipeHash,
      },
    );
    seen.add(key);
    added += 1;
  }
  if (added > 0) {
    const keys = [...seen].slice(-2000);
    await writeFileAtomic(seenFile, `${JSON.stringify({ keys }, null, 2)}\n`);
  }
  return added;
}

/** Snapshot rendered into `opscrew status` for a Swarm autoscaler (Own Swarm or Portainer Swarm). */
export interface SwarmAutoscaleStatusSnapshot {
  /** `unknown` when nothing could be read of it, so it may be scaling. */
  readonly state: "armed" | "paused" | "unknown";
  /** Why it is paused, or why its state is unknown. */
  readonly pauseReason?: string;
  readonly approvedRecipeHash: string;
  readonly installedRecipeHash?: string;
  /** Why the installed recipe could not be read: whether it is the approved one isn't known then. */
  readonly recipeUnread?: string;
  readonly services: readonly {
    readonly service: string;
    readonly currentCopies: number;
    readonly minCopies: number;
    readonly maxCopies: number;
    readonly cooldownRemainingSec?: number;
  }[];
  readonly actions: readonly SwarmActionLogEntry[];
}

/**
 * Formats the Swarm autoscaler section for `opscrew status` (Own Swarm & Portainer Swarm):
 * its state, installed recipe hash vs approved hash, current replicas, cooldown,
 * last five actions, and open alerts (ADR 0042 D9, FR-11329).
 */
export function formatSwarmAutoscaleStatusLines(snapshot: SwarmAutoscaleStatusSnapshot): string[] {
  const lines: string[] = [];
  const stateText =
    snapshot.state === "armed"
      ? "armed"
      : `${snapshot.state}${snapshot.pauseReason ? ` (${snapshot.pauseReason})` : ""}`;
  lines.push(`Swarm autoscaler: ${stateText}`);

  const approvedShort = snapshot.approvedRecipeHash.slice(0, 12);
  const installedShort = snapshot.installedRecipeHash?.slice(0, 12);
  const hashMismatch =
    snapshot.installedRecipeHash !== undefined &&
    snapshot.installedRecipeHash !== snapshot.approvedRecipeHash;
  lines.push(
    snapshot.recipeUnread !== undefined
      ? `  Recipe hash: unknown, it could not be read (${snapshot.recipeUnread}); approved ${approvedShort}`
      : snapshot.installedRecipeHash === undefined
        ? `  Recipe hash: not installed (approved ${approvedShort})`
        : hashMismatch
          ? `  Recipe hash: MISMATCH — installed ${installedShort}, approved ${approvedShort}`
          : `  Recipe hash: ${installedShort} (matches approved)`,
  );

  for (const svc of snapshot.services) {
    const cool =
      svc.cooldownRemainingSec !== undefined && svc.cooldownRemainingSec > 0
        ? `, cooldown ${svc.cooldownRemainingSec}s remaining`
        : "";
    lines.push(
      `  ${svc.service}: ${svc.currentCopies} replicas (bounds ${svc.minCopies}..${svc.maxCopies}${cool})`,
    );
  }

  const lastFive = snapshot.actions.slice(-5);
  if (lastFive.length === 0) {
    lines.push("  Last actions: none recorded yet");
  } else {
    lines.push("  Last actions (up to 5):");
    for (const a of lastFive) {
      const copies =
        a.fromCopies !== undefined && a.targetCopies !== undefined
          ? ` (${a.fromCopies} -> ${a.targetCopies})`
          : "";
      lines.push(`    ${a.at} ${a.service} ${a.action}${copies}: ${a.reason}`);
    }
  }

  const alerts: string[] = [];
  if (hashMismatch) {
    alerts.push(
      `Installed recipe hash (${installedShort}) differs from approved hash (${approvedShort}).`,
    );
  }
  const latestAlert = [...snapshot.actions]
    .reverse()
    .find((a) => SWARM_ALERT_ACTIONS.has(a.action));
  if (latestAlert !== undefined) {
    alerts.push(
      `${latestAlert.at} ${latestAlert.service} ${latestAlert.action}: ${latestAlert.reason}`,
    );
  }
  lines.push(
    alerts.length === 0
      ? "  Open alerts: none"
      : `  Open alerts (${alerts.length}): ${alerts.join(" | ")}`,
  );
  return lines;
}

/**
 * `status` of an app on the user's own Docker Swarm, read over SSH from its manager, read-only: each
 * service of the stack with its copies and how its last update went, then the version that runs.
 * Before the first deploy the plan's components only; a manager that can't be read is a note.
 */
export async function ownSwarmStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions & { check?: () => Promise<void> } = {},
): Promise<ComponentStatusReport> {
  const planned = componentStatusLines(plan, undefined);
  // Recorded before the first stage, so a first deploy that stopped there counts too (#619).
  if (!hasDeployment(plan) && (await readOwnSwarmPin(deps.paths)) === undefined) {
    return { lines: planned };
  }
  const stack = swarmStackName(plan.app.name);
  try {
    await options.check?.();
    const { remote } = await connectOwnServer(deps, {
      hostKey: options.hostKey,
      services: options.services?.own,
    });
    deps.reporter.step("Reading the app's services on your Docker Swarm (read-only)");
    const facts = await inspectSwarmHost(remote);
    const versions = await swarmServiceVersions(remote, stack);
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "read the app's Docker Swarm services (read-only)",
      target: "own server",
      decision: "allow",
    });
    const prefix = `${stack}_`;
    const services = facts.services.filter((service) => service.stack === stack);
    if (services.length === 0) {
      return {
        lines: [
          ...planned,
          deps.redactor.redact(
            `The stack ${stack} isn't on your Docker Swarm. \`opscrew provision\` deploys it again.`,
          ),
        ],
      };
    }
    const state =
      swarmOneShots(plan).length === 0 ? [] : ((await swarmStackState(remote, stack)) ?? []);
    const once = oneShotResults(plan, stack, state).map(({ text }) => `  ${text}`);
    const pin = await readOwnSwarmPin(deps.paths);
    const lines = longRunning(plan, services).map(({ name, replicas }) => {
      const update = versions.find((version) => version.name === name)?.update ?? "";
      const said = SWARM_UPDATES[update];
      return `  ${name.slice(prefix.length)}: ${replicas} running${said === undefined ? "" : `; ${said}`}`;
    });
    // An app without a website has only its workers and its scheduled jobs.
    const app = ["app", ...plan.processes.workers.map(({ name }) => name), "cron"]
      .map((service) => versions.find(({ name }) => name === prefix + service)?.image)
      .find((image) => image !== undefined);
    const noCheck = checkLeftOut(plan);
    const deploys = await ownSwarmDeploysReport(deps, plan, options, app);
    let autoscaleLines: string[] = [];
    if (plan.scaling?.swarmAutoscale !== undefined) {
      const autoscale = plan.scaling.swarmAutoscale;
      const approved = renderSwarmScalerRecipe(plan, {
        billing: "kept",
        monthlyTotal: plan.cost.monthly.amount,
        currency: autoscale.monthlyBudgetCap.currency,
      });
      const hostAutoscale = await inspectSwarmAutoscaleHost(remote, plan.app.name);
      const logRes = await remote.run(
        `cat "${appDir(plan)}/.controllers/actions.log" 2>/dev/null || true`,
        { timeoutMs: 10_000 },
      );
      const actions = parseSwarmActionsLog(logRes.stdout);
      await ingestSwarmActionsAudit(
        deps,
        { app: plan.app.name, environment: plan.environment?.name ?? "prod" },
        actions,
      );
      const parseCurrent = (svcName: string) => {
        const found = services.find((s) => s.name === `${prefix}${svcName}`);
        const match = found?.replicas.match(/^(\d+)\/(\d+)$/);
        return match?.[2] ? Number(match[2]) : 0;
      };
      const tracked = [
        ...(autoscale.web === undefined
          ? []
          : [
              {
                service: "app",
                currentCopies: parseCurrent("app"),
                minCopies: autoscale.web.minCopies,
                maxCopies: autoscale.web.maxCopies,
              },
            ]),
        ...(autoscale.workers ?? []).map((w) => ({
          service: w.worker,
          currentCopies: parseCurrent(w.worker),
          minCopies: w.minCopies,
          maxCopies: w.maxCopies,
        })),
      ];
      autoscaleLines = [
        "",
        ...formatSwarmAutoscaleStatusLines({
          state: hostAutoscale.hasTimer ? "armed" : "paused",
          ...(hostAutoscale.hasTimer ? {} : { pauseReason: "systemd timer not installed" }),
          approvedRecipeHash: approved.recipeSha256,
          ...(hostAutoscale.installedRecipeSha256 === undefined
            ? {}
            : { installedRecipeHash: hostAutoscale.installedRecipeSha256 }),
          services: tracked,
          actions,
        }).map((line) => deps.redactor.redact(line)),
      ];
    }
    const addonLines = await swarmAddonStatusLines(deps, plan, async () =>
      withSwarmOwners(
        withSwarmServices(swarmAddonsOf(deps, plan), facts.services),
        stack,
        (await inspectSwarmAddonState(remote)).managedStacks,
      ),
    );
    return {
      lines: [
        `Services of the stack ${stack} on your Docker Swarm:`,
        ...[...lines, ...once].map((line) => deps.redactor.redact(line)),
        ...(pin?.unfinished === true ? [`  ${SWARM_UNFINISHED}`] : []),
        `  ${SWARM_SHOWS}`,
        ...autoscaleLines,
        ...(addonLines.length === 0 ? [] : ["", ...addonLines]),
        "",
        ...deploys.lines,
        ...(noCheck === undefined ? [] : ["", noCheck]),
      ],
      deploys: deploys.deploys,
    };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return {
      lines: [
        ...planned,
        deps.redactor.redact(`OpsCrew could not read your Docker Swarm. ${errorText(error)}`),
      ],
    };
  }
}
