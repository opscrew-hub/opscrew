/**
 * `status`'s scaling controller section (feature 058, ADR 0042 D9 & Decision 7): reads the
 * target's `/srv/apps/<app>/.controllers/` state, pause marker, recipe hashes and `actions.log`
 * over `status`'s existing read-only SSH path (never adding a credential or reading secrets),
 * deduplicates new actions by `(time, holder, controller, action)` and copies each once into the
 * user's local audit log via `recordCrashLoopAudit` / `recordAutoscaleAudit`, and formats the
 * per-controller summary.
 */
import { join } from "node:path";
import {
  errorText,
  isUserFacingError,
  listText,
  type ProjectPaths,
  writeFileAtomic,
} from "@opscrew/core";
import {
  CONTROLLER_STALE_SECONDS,
  CONTROLLER_WAITS,
  CONTROLLER_WAITS_SECONDS,
} from "@opscrew/iac-templates";
import { type DeployPlan, onOneServer } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { type PoolCredentialOptions, reprobeAutoscalePoolToken } from "../provision/autoscale-pool";
import { shortImage } from "../rollback/versions";
import { recordAutoscaleAudit, recordCrashLoopAudit } from "../scaling";
import { readValidJson } from "../shared/files";
import { poolPlace } from "../shared/pool-place";
import { leftPoolLine, unreadPoolLine } from "../shared/pool-record";
import {
  CONTROLLERS_MARK,
  type ControllerActionEntry,
  type ControllerLastRun,
  type ControllerName,
  type ControllersStatus,
  controllersCommand,
  isControllerAlertAction,
  type PoolServerSummary,
  parseControllersOutput,
  poolIdOnApp,
  readApprovedControllerHashes,
  serversOnDemandText,
} from "./controllers";
import { appServerCommand } from "./resources";
import type { ComponentStatusOptions } from "./run";

/** Machine-local deduplication cursor for target-originated audit log entries. */
const AuditSeenStoreSchema = z.object({
  version: z.literal(1),
  seen: z.array(z.string()),
});

/** Maximum `(time, holder)` keys retained in the local deduplication cursor. */
const MAX_SEEN_KEYS = 2000;

/** `status`'s line on a controller's last run, with what to do when it doesn't run or waits for long. */
function lastRunLine(
  controller: ControllerName,
  run: ControllerLastRun | undefined,
  flags: string,
): string {
  const provision = `\`npx opscrew provision${flags}\``;
  if (run === undefined) return `    Last run: not known until ${provision} updates it`;
  const { at, result, since, alert } = run;
  const why = Object.hasOwn(CONTROLLER_WAITS, result) ? CONTROLLER_WAITS[result] : undefined;
  const said =
    result === "new"
      ? `none yet, installed ${formatUtc(at)}`
      : why === undefined
        ? `${formatUtc(at)}, ${result}`
        : `${formatUtc(at)}. It did nothing: ${why} (since ${formatUtc(since)})`;
  if (alert === undefined) return `    Last run: ${said}`;
  const todo =
    alert === "stale"
      ? `It last ran over ${CONTROLLER_STALE_SECONDS / 60} minutes ago, so it doesn't run now. ${provision} starts its timer again; on the server, \`systemctl status 'opscrew-${controller}@*'\` says why it stopped.`
      : `It has done nothing for over ${CONTROLLER_WAITS_SECONDS / 60} minutes.`;
  return `    Last run: ${said}. ${todo}`;
}

/** ` since <time>` and the like; empty without a time. */
const when = (word: string, time: string | undefined) =>
  time === undefined ? "" : ` ${word} ${formatUtc(time)}`;

/** What `status` says of each state. */
const POOL_WORDS: Record<PoolServerSummary["state"], (server: PoolServerSummary) => string> = {
  waiting: (s) => `none, and no new one${when("before", s.until) || " yet"}`,
  asked: () => "about to be made",
  unsure: (s) =>
    `making it failed or your provider doesn't list it any more, so something of it may be there and cost money; no new one${when("before", s.until) || " yet"}`,
  making: (s) => `being made${when("since", s.since)}`,
  ready: (s) => `ready${when("since", s.since)}`,
  spare: () => "ready, without a copy: it goes unless the app needs it soon",
  down: (s) => `made, but not running${when("since", s.since)}`,
  leaving: () => "about to be deleted",
  deleting: (s) => `being deleted${when("since", s.since)}`,
};

/** `status`'s line on the servers on demand. */
function poolLine(pool: PoolServerSummary[] | "unreadable"): string {
  if (pool === "unreadable") {
    return "    Servers: not known: .controllers/pool.slots is missing, damaged or from before the server's last restart. Its program writes it again when it next runs; until then, look at your provider for what exists.";
  }
  if (pool.length === 0) return "    Servers: none now, so they cost nothing";
  return `    Servers: ${listText(pool.map((s) => `${s.name} (${POOL_WORDS[s.state](s)})`))}`;
}

/** Local state file recording `(time, holder)` keys already copied into the user's audit log. */
function auditSeenFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "controller-audit-seen.json");
}

/**
 * Deduplication key for a target action entry: `(time, holder, controller, action)` — a superset
 * of ADR 0042 D9's `(time, holder)` so two distinct actions recorded within the same second by one
 * invocation are never conflated.
 */
export function controllerActionDedupKey(
  entry: Pick<ControllerActionEntry, "time" | "holder" | "controller" | "action">,
): string {
  return `${entry.time}|${entry.holder}|${entry.controller}|${entry.action}`;
}

/**
 * Copies new target-originated controller actions from `entries` into `deps.audit` once,
 * deduplicating by `(time, holder, controller, action)` across runs using an atomically written
 * machine-local cursor in `.opscrew/` (best-effort across concurrent local processes).
 * Returns the count of newly appended entries.
 */
export async function syncControllerActionsToAudit(
  deps: Pick<PhaseDeps, "audit" | "paths" | "redactor">,
  plan: Pick<DeployPlan, "app" | "environment">,
  entries: readonly ControllerActionEntry[],
): Promise<number> {
  if (entries.length === 0) return 0;
  const stored = await readValidJson(auditSeenFile(deps.paths), AuditSeenStoreSchema);
  const seenList = stored?.seen ?? [];
  const seen = new Set(seenList);
  const policy = {
    app: plan.app.name,
    environment: plan.environment?.name ?? "prod",
  };
  let appended = 0;

  for (const entry of entries) {
    if (
      entry.action === "noop" ||
      (entry.controller === "autoscale" && entry.action === "cooldown")
    ) {
      continue;
    }
    const key = controllerActionDedupKey(entry);
    if (seen.has(key)) continue;
    const meta = {
      origin: "target" as const,
      at: entry.time,
      holder: deps.redactor.redact(entry.holder),
      recipeHash: entry.recipeHash,
    };
    const decision = { action: entry.action, reason: deps.redactor.redact(entry.reason) };
    if (entry.controller === "crash-loop") {
      await recordCrashLoopAudit(deps.audit, policy, decision, meta);
    } else if (entry.controller === "pool") {
      await deps.audit.append({
        at: meta.at,
        kind: "provider-call",
        actor: "opscrew",
        action: `pool:${decision.action}`,
        target: `${policy.app}:${policy.environment}`,
        decision: isControllerAlertAction(entry) ? "deny" : "allow",
        detail: `[target holder=${meta.holder} recipe=${meta.recipeHash.slice(0, 12)}] ${decision.reason}`,
      });
    } else if (entry.action === "self-start") {
      await deps.audit.append({
        at: meta.at,
        kind: "provider-call",
        actor: "opscrew",
        action: `autoscale:${decision.action}`,
        target: `${policy.app}:${policy.environment}`,
        decision: "allow",
        detail: `[target holder=${meta.holder} recipe=${meta.recipeHash.slice(0, 12)}] ${decision.reason}`,
      });
    } else {
      await recordAutoscaleAudit(deps.audit, policy, decision, meta);
    }
    seen.add(key);
    seenList.push(key);
    appended++;
  }

  if (appended > 0) {
    const bounded = seenList.length > MAX_SEEN_KEYS ? seenList.slice(-MAX_SEEN_KEYS) : seenList;
    await writeFileAtomic(
      auditSeenFile(deps.paths),
      `${JSON.stringify({ version: 1, seen: bounded }, null, 2)}\n`,
    );
  }
  return appended;
}

/** Formats a single action line for `opscrew status` human output. */
function formatActionLine(entry: ControllerActionEntry): string {
  const details: string[] = [];
  if (entry.from !== undefined && entry.to !== undefined) {
    details.push(`from ${shortImage(entry.from)} to ${shortImage(entry.to)}`);
  }
  if (entry.copies !== undefined && entry.copies.length > 0) {
    details.push(`copies: ${entry.copies.join(", ")}`);
  }
  const suffix = details.length === 0 ? "" : ` (${details.join("; ")})`;
  return `      ${formatUtc(entry.time)}  ${entry.action}  ${entry.reason}${suffix}`;
}

const CONTROLLER_TITLES: Record<ControllerName, string> = {
  "crash-loop": "Crash-loop rollback",
  autoscale: "Autoscaler",
  pool: "Servers on demand",
};

/** The line on a pool's token that reaches more than the pool, which `place` holds. */
const isolationAlertLine = (alert: string, place: string, flags: string): string =>
  `  Pool token isolation alert: ${alert} Remove the foreign resource(s) from the pool ${place} or rotate the token with \`npx opscrew rotate${flags} controller-token\`.`;

/**
 * Formats the human-readable `Controllers` section for `opscrew status` and `opscrew_status`.
 * `place`: what holds the pool alone, as its provider names it.
 */
export function controllerStatusLines(
  status: ControllersStatus,
  flags: string,
  place = "project",
): string[] {
  if (
    status.controllers.length === 0 &&
    status.poolIsolationAlert === undefined &&
    status.poolIsolationNote === undefined
  ) {
    return [];
  }
  const lines: string[] = ["Controllers (read from the server now):"];
  for (const ctrl of status.controllers) {
    const title = CONTROLLER_TITLES[ctrl.controller];
    const stateWords =
      ctrl.paused && !ctrl.armed
        ? "paused and disarmed"
        : ctrl.paused
          ? "paused"
          : ctrl.armed
            ? ctrl.controller === "pool"
              ? "on"
              : "armed"
            : "disarmed";
    const reasonSuffix = ctrl.disarmedReason === undefined ? "" : ` (${ctrl.disarmedReason})`;
    lines.push(`  ${title}: ${stateWords}${reasonSuffix}`);

    if (ctrl.paused) {
      const since =
        ctrl.pause?.pausedAt === undefined ? "" : ` since ${formatUtc(ctrl.pause.pausedAt)}`;
      const reason = ctrl.pause?.reason === undefined ? "" : `: ${ctrl.pause.reason}`;
      lines.push(
        `    Paused${since}${reason}. Run \`npx opscrew rollback${flags} --resume\` once the fix is ready.`,
      );
    }

    if (ctrl.installedRecipeHash !== undefined) {
      const installedShort = `sha256:${ctrl.installedRecipeHash.slice(0, 12)}`;
      if (ctrl.approvedRecipeHash !== undefined) {
        const approvedShort = `sha256:${ctrl.approvedRecipeHash.slice(0, 12)}`;
        lines.push(
          ctrl.recipeHashMatches === true
            ? `    Recipe: ${installedShort} (matches approved recipe)`
            : `    Recipe: ${installedShort} (mismatch: approved ${approvedShort})`,
        );
      } else {
        lines.push(`    Recipe: ${installedShort} (approved hash not recorded on this computer)`);
      }
    } else if (ctrl.approvedRecipeHash !== undefined) {
      lines.push(
        `    Recipe: missing on server (approved sha256:${ctrl.approvedRecipeHash.slice(0, 12)})`,
      );
    }

    if (ctrl.installedRecipeHash !== undefined || ctrl.lastRun !== undefined) {
      lines.push(lastRunLine(ctrl.controller, ctrl.lastRun, flags));
    }

    if (ctrl.controller === "crash-loop") {
      if (ctrl.rollbackProgress === "failed" || ctrl.rollbackProgress === "interrupted") {
        const where =
          ctrl.failedServer === undefined
            ? ""
            : ` on server ${ctrl.failedServer} (kept out of load)`;
        lines.push(
          `    Rollback stopped halfway${where}; deploys remain paused until you recover and run \`npx opscrew rollback${flags} --resume\`.`,
        );
      } else if (ctrl.rollbackProgress === "in-progress") {
        lines.push("    Rollback in progress.");
      }
      if (ctrl.serverReleases !== undefined) {
        const entries = Object.entries(ctrl.serverReleases);
        if (entries.length > 0) {
          const formatted = entries.map(([server, digest]) => {
            const label = digest === "unknown" ? "unknown" : shortImage(digest);
            return `${server}: ${label}${server === ctrl.failedServer ? " (out of load)" : ""}`;
          });
          lines.push(`    Server releases: ${formatted.join(", ")}`);
        }
      }
    }

    if (ctrl.activeCopies !== undefined || ctrl.cooldownLeftSeconds !== undefined) {
      const parts: string[] = [];
      if (ctrl.activeCopies !== undefined) {
        parts.push(
          `Active copies: ${ctrl.activeCopies.length === 0 ? "none" : ctrl.activeCopies.join(", ")}`,
        );
      }
      if (ctrl.cooldownLeftSeconds !== undefined) {
        parts.push(
          ctrl.cooldownLeftSeconds === 0
            ? "cooldown: ready"
            : `cooldown left: ${ctrl.cooldownLeftSeconds}s`,
        );
      }
      lines.push(`    ${parts.join("; ")}`);
    }

    if (ctrl.lastSelfStart !== undefined) {
      lines.push(
        `    Self-start: ${formatUtc(ctrl.lastSelfStart.at)} — ${ctrl.lastSelfStart.reason}`,
      );
    }

    for (const w of ctrl.workers ?? []) {
      const parts = [
        `running on: ${w.activeCopies.length > 0 ? w.activeCopies.join(", ") : w.silent === undefined ? "none" : "not known"}`,
        ...(w.silent === undefined ? [] : [`${w.silent} doesn't answer`]),
        ...(w.draining === undefined ? [] : [`finishing its job on ${w.draining}`]),
        w.backlog === undefined
          ? "no valid backlog reading"
          : `backlog ${w.backlog}${w.readAt === undefined ? "" : ` at ${formatUtc(w.readAt)}`}`,
        ...(w.cooldownLeftSeconds === undefined || w.cooldownLeftSeconds === 0
          ? []
          : [`cooldown left: ${w.cooldownLeftSeconds}s`]),
      ];
      lines.push(`    Worker ${w.worker}: ${parts.join("; ")}`);
    }

    if (ctrl.onDemand !== undefined) lines.push(`    ${serversOnDemandText(ctrl.onDemand)}.`);
    if (ctrl.pool !== undefined) lines.push(poolLine(ctrl.pool));
    if (ctrl.scalingWaits === true) {
      lines.push(
        `    Scaling isn't on yet: once a deploy has run with these servers in the plan, \`npx opscrew provision${flags}\` tries one of them and turns it on.`,
      );
    }

    if (ctrl.openAlert !== undefined) {
      lines.push(
        `    Open alert: ${ctrl.openAlert.action} at ${formatUtc(ctrl.openAlert.time)}: ${ctrl.openAlert.reason}`,
      );
    } else {
      lines.push("    Open alert: none");
    }

    if (ctrl.recentActions.length > 0) {
      lines.push("    Last actions:");
      for (const action of ctrl.recentActions) {
        lines.push(formatActionLine(action));
      }
    }
  }
  if (status.poolIsolationAlert !== undefined) {
    lines.push(isolationAlertLine(status.poolIsolationAlert, place, flags));
  } else if (status.poolIsolationNote !== undefined) {
    lines.push(`  Pool token isolation: ${status.poolIsolationNote}`);
  }
  return lines;
}

/** True when `plan` declares a scaling controller (forward-compatible with PR 3 / PR 6). */
function planHasController(plan: DeployPlan): boolean {
  const { scaling } = plan;
  return (
    scaling?.crashLoopRollback !== undefined ||
    scaling?.autoscale !== undefined ||
    scaling?.workerAutoscale !== undefined
  );
}

/**
 * Reads the scaling controllers' status from the app's primary server over `status`'s existing
 * read-only SSH path (or from `serverOutput` already read by `deploysCommand`, opening no second
 * connection), copies new actions once into the user's audit log, and returns both redacted
 * display lines and structured {@link ControllersStatus}.
 */
export async function controllerStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  optionsOrOutput: ComponentStatusOptions | string = {},
  poolOptions?: Pick<PoolCredentialOptions, "pool">,
): Promise<{ lines: string[]; controllers?: ControllersStatus }> {
  const report = await readControllerStatus(deps, plan, optionsOrOutput, poolOptions);
  // Servers on demand that no plan names any more: nothing else in the status would say so.
  const left = await leftPoolLine(deps, plan);
  if (left === undefined) return report;
  return { ...report, lines: [...report.lines, deps.redactor.redact(left)] };
}

/**
 * What this computer can say of the servers on demand while `app` couldn't be read: the pool on its
 * record, and what the provider answers about the pool's token. Nothing, and no question to the
 * provider, without a record.
 */
export async function unreadPoolReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Pick<PoolCredentialOptions, "pool"> = {},
): Promise<{ lines: string[]; controllers?: ControllersStatus }> {
  const read = await unreadPoolLine(deps, plan);
  if (read === undefined) return { lines: [] };
  const line = deps.redactor.redact(read);
  const { place, ...isolation } = await poolIsolation(deps, plan, options.pool);
  const { poolIsolationAlert, poolIsolationNote } = isolation;
  // A damaged record says the same in both.
  if ((poolIsolationAlert ?? poolIsolationNote ?? line) === line) return { lines: [line] };
  const status: ControllersStatus = { controllers: [], syncedAuditCount: 0, ...isolation };
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const [, ...isolationLines] = controllerStatusLines(status, flags, place);
  return {
    lines: [line, ...isolationLines.map((each) => deps.redactor.redact(each))],
    controllers: status,
  };
}

/**
 * What the provider says about the pool's token, as an alert or a note; neither when it is fine.
 * `poolId`: the pool's own id in the recipe on `app`, when that was read.
 */
async function poolIsolation(
  deps: PhaseDeps,
  plan: DeployPlan,
  pool: PoolCredentialOptions["pool"],
  poolId?: string,
): Promise<
  Pick<ControllersStatus, "poolIsolationAlert" | "poolIsolationNote"> & { place?: string }
> {
  const probed = await reprobeAutoscalePoolToken(deps, plan, { pool, poolId });
  if (probed?.status === "failed") {
    return { poolIsolationAlert: probed.detail, place: probed.place };
  }
  if (probed?.status === "skipped") return { poolIsolationNote: probed.reason };
  // A provider that can't be asked says nothing about the token (T10021).
  if (probed?.status === "error") return { poolIsolationNote: probed.detail };
  return {};
}

async function readControllerStatus(
  deps: PhaseDeps,
  plan: DeployPlan,
  optionsOrOutput: ComponentStatusOptions | string,
  poolOptions: Pick<PoolCredentialOptions, "pool"> | undefined,
): Promise<{ lines: string[]; controllers?: ControllersStatus }> {
  if (!onOneServer(plan.target.provider)) {
    return { lines: [] };
  }
  const approvedHashes = await readApprovedControllerHashes(deps.paths);
  const expected =
    planHasController(plan) ||
    approvedHashes["crash-loop"] !== undefined ||
    approvedHashes.autoscale !== undefined ||
    approvedHashes.pool !== undefined;

  const {
    poolIsolationAlert,
    poolIsolationNote,
    place = "project",
  } = await poolIsolation(
    deps,
    plan,
    poolOptions?.pool ??
      (typeof optionsOrOutput === "string" ? undefined : optionsOrOutput.services?.serverPool),
    typeof optionsOrOutput === "string" ? poolIdOnApp(optionsOrOutput) : undefined,
  );

  let stdout: string;
  let openedConnection = false;
  if (typeof optionsOrOutput === "string") {
    stdout = optionsOrOutput;
  } else {
    try {
      const { remote, command } = await appServerCommand(
        deps,
        plan,
        optionsOrOutput,
        controllersCommand(plan),
        "the controllers' status",
      );
      const result = await remote.run(command, { timeoutMs: 30_000 });
      openedConnection = true;
      if (result.exitCode !== 0 || !result.stdout.includes(CONTROLLERS_MARK)) {
        if (!expected && poolIsolationAlert === undefined) return { lines: [] };
        const errLines = [
          deps.redactor.redact(
            `Controllers: OpsCrew could not read them over SSH (exit code ${result.exitCode}).`,
          ),
        ];
        if (poolIsolationAlert !== undefined) {
          const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
          errLines.push(deps.redactor.redact(isolationAlertLine(poolIsolationAlert, place, flags)));
          return {
            lines: errLines,
            controllers: { controllers: [], syncedAuditCount: 0, poolIsolationAlert },
          };
        }
        return { lines: errLines };
      }
      stdout = result.stdout;
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      if (!expected && poolIsolationAlert === undefined) return { lines: [] };
      const errLines = [
        deps.redactor.redact(`Controllers: OpsCrew could not read them. ${errorText(error)}`),
      ];
      if (poolIsolationAlert !== undefined) {
        const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
        errLines.push(deps.redactor.redact(isolationAlertLine(poolIsolationAlert, place, flags)));
        return {
          lines: errLines,
          controllers: { controllers: [], syncedAuditCount: 0, poolIsolationAlert },
        };
      }
      return { lines: errLines };
    }
  }

  const parsed = parseControllersOutput(stdout, {
    nowMs: deps.clock.now().getTime(),
    approvedHashes,
  });
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  if (!parsed.present || parsed.controllers.length === 0) {
    if (!expected && poolIsolationAlert === undefined && poolIsolationNote === undefined) {
      return { lines: [] };
    }
    const status: ControllersStatus = {
      controllers: [],
      syncedAuditCount: 0,
      ...(poolIsolationAlert !== undefined ? { poolIsolationAlert } : {}),
      ...(poolIsolationNote !== undefined ? { poolIsolationNote } : {}),
    };
    const extraLines =
      poolIsolationAlert !== undefined || poolIsolationNote !== undefined
        ? controllerStatusLines(status, flags, place).slice(1)
        : [];
    return {
      lines: [
        "Controllers (read from the server now):",
        "  No installed controller state found in .controllers/ on the server.",
        ...extraLines,
      ].map((line) => deps.redactor.redact(line)),
      ...(poolIsolationAlert !== undefined || poolIsolationNote !== undefined
        ? { controllers: status }
        : {}),
    };
  }

  if (openedConnection) {
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "read the controllers' status (read-only)",
      target: plan.target.provider === "own" ? "own server" : "server",
      decision: "allow",
    });
  }

  const syncedAuditCount = await syncControllerActionsToAudit(deps, plan, parsed.entries);
  const status: ControllersStatus = {
    controllers: parsed.controllers,
    syncedAuditCount,
    ...(poolIsolationAlert !== undefined ? { poolIsolationAlert } : {}),
    ...(poolIsolationNote !== undefined ? { poolIsolationNote } : {}),
  };
  return {
    lines: controllerStatusLines(status, flags, place).map((line) => deps.redactor.redact(line)),
    controllers: status,
  };
}
