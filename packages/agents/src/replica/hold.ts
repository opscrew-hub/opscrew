/**
 * A promotion's hold (ADR 0042, the "one hold" amendment): `promotion <db>:<time>` in the app's
 * folder on every server it changes, taken before the first change and removed after the last, so
 * no deploy, restore, copy command or controller touches the app meanwhile. Each write and removal
 * takes the app's start lock there. The same promotion run again takes its own hold on, so running
 * `opscrew db promote` again always ends it.
 */
import {
  describeHold,
  HOLD_FILE,
  holdLine,
  holdTest,
  OpsCrewError,
  parseHold,
} from "@opscrew/core";
import { appDir, shellQuote } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { failureDetail } from "../move/app-env";
import type { MoveShell } from "../move/shells";
import { serverWords } from "../shared";

/** How long a hold waits for the start lock: longer than a controller's run holds it. */
const LOCK_WAIT_SECONDS = 300;

/** What a promotion of `db` holds the app with, at `since`. */
export function promotionHold(db: string, since: string): string {
  return holdLine("promotion", `${db}:${since}`);
}

/** The start of every script: the app's folder and its start lock (exit 75 while something has it). */
function locked(plan: DeployPlan): string[] {
  return [
    "# opscrew: a promotion's hold",
    "set -eu",
    `cd ${appDir(plan)}`,
    "exec 7>.start.lock",
    `flock -w ${LOCK_WAIT_SECONDS} 7 || exit 75`,
  ];
}

/** The sh `case` pattern of a hold by a promotion of `db`, whenever it began. */
const ours = (db: string): string => `${shellQuote(`promotion ${db}:`)}*`;

/**
 * What {@link takeHold} did: `new` when this run took the hold, `ours` when an earlier run of the
 * same promotion left it, `silent` when the server did not answer, so it may hold or not.
 */
export type HoldTaken = "new" | "ours" | "silent";

/** Something other than this promotion holds the app, or is at work on it: no hold was taken. */
export class HeldByOtherError extends OpsCrewError {}

/** Runs `script` on `shell`, turning a busy or failing server into what the user can do. */
async function underLock(
  deps: Pick<PhaseDeps, "redactor">,
  shell: MoveShell,
  script: readonly string[],
  what: { failed: string; again: string; maySilent?: boolean },
) {
  const result = await shell.remote.run("sh -s", {
    input: `${script.join("\n")}\n`,
    timeoutMs: (LOCK_WAIT_SECONDS + 30) * 1000,
  });
  const where = serverWords(shell.name);
  if (result.exitCode === 75) {
    throw new HeldByOtherError(
      "PHASE_PRECONDITION",
      `${what.failed} on ${where}: a deploy, a snapshot or the autoscaler is at work there`,
      { hint: `Wait until it ends, then run \`${what.again}\` again.` },
    );
  }
  const silent = result.exitCode === 255 || result.timedOut === true;
  if (silent && what.maySilent === true) return "silent" as const;
  if (silent || (result.exitCode !== 0 && result.exitCode !== 76)) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${what.failed} on ${where}${failureDetail(result, deps.redactor)}`,
      { hint: `Check that ${where} is on and reachable, then run \`${what.again}\` again.` },
    );
  }
  return result;
}

/**
 * Holds the app on `shell`'s server for the promotion of `db`, unless something else holds it.
 * @throws OpsCrewError `PHASE_PRECONDITION` when something else holds the app or has its lock, and
 * `COMMAND_FAILED` when the server fails, or doesn't answer without `maySilent`.
 */
export async function takeHold(
  deps: Pick<PhaseDeps, "redactor">,
  shell: MoveShell,
  plan: DeployPlan,
  db: string,
  o: { since: string; again: string; flags: string; maySilent?: boolean },
): Promise<HoldTaken> {
  const result = await underLock(
    deps,
    shell,
    [
      ...locked(plan),
      `if ${holdTest()}; then`,
      `  held=$(head -n 1 ${HOLD_FILE})`,
      `  case "$held" in ${ours(db)}) echo ours; exit 0 ;; esac`,
      `  printf 'held %s\\n' "$held"`,
      "  exit 76",
      "fi",
      "umask 077",
      `mkdir -p "$(dirname ${HOLD_FILE})"`,
      `tmp=$(mktemp ${HOLD_FILE}.XXXXXX)`,
      `printf '%s\\n' ${shellQuote(promotionHold(db, o.since))} > "$tmp"`,
      `mv -f "$tmp" ${HOLD_FILE}`,
      `sync -f ${HOLD_FILE} 2> /dev/null || true`,
      "echo new",
    ],
    {
      failed: "Could not hold the app",
      again: o.again,
      ...(o.maySilent === undefined ? {} : { maySilent: o.maySilent }),
    },
  );
  if (result === "silent") return result;
  if (result.exitCode === 76) {
    const line = result.stdout
      .trim()
      .replace(/^held ?/, "")
      .trim();
    const { who, end } = describeHold(parseHold(line), o.flags);
    throw new HeldByOtherError(
      "PHASE_PRECONDITION",
      `${who} holds the app on ${serverWords(shell.name)}`,
      { hint: end },
    );
  }
  return result.stdout.trim() === "ours" ? "ours" : "new";
}

/**
 * Ends the hold that a promotion of `db` left on `shell`'s server, with `since` only the one begun
 * then; any other hold stays.
 */
export async function releaseHold(
  deps: Pick<PhaseDeps, "redactor">,
  shell: MoveShell,
  plan: DeployPlan,
  db: string,
  again: string,
  since?: string,
): Promise<void> {
  const mine = since === undefined ? ours(db) : shellQuote(promotionHold(db, since));
  await underLock(
    deps,
    shell,
    [
      ...locked(plan),
      "# release",
      `if ${holdTest()}; then`,
      `  case "$(head -n 1 ${HOLD_FILE})" in ${mine}) rm -f ${HOLD_FILE} ;; esac`,
      "fi",
    ],
    { failed: "Could not end the promotion's hold of the app", again },
  );
}
