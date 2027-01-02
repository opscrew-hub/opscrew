/**
 * One operation's hold of the app (ADR 0042, the "one hold" amendment): `promotion <db>:<time>`,
 * `move <what>:<time>` or `rotation <hash>` in the app's folder on each server it changes, taken before the first change
 * and removed after the last, so no deploy, restore, copy command or controller touches the app
 * meanwhile. Each write and removal takes the app's start lock there. The same operation run again
 * takes its own hold on, so running its command again always ends it. A rotation's is the one its
 * `rotate.sh` also takes on each server and ends there.
 */
import {
  APP_CONTROL_RUN_ID_ERE,
  runningBenchmark,
  STOPPED_MARKER,
  StoppedMarkerSchema,
} from "@opscrew/connector-ssh-host";
import {
  closedTest,
  describeHold,
  HOLD_FILE,
  holdLine,
  holdTest,
  type NamedRotation,
  namedHoldOf,
  OpsCrewError,
  parseHold,
  replaceNames,
  sha256Hex,
} from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { appDir, shellQuote } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { benchmarkRunning, ServerBusyError } from "../benchmark/refusal";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { failureDetail } from "../move/app-env";
import type { MoveShell } from "../move/shells";
import { closedRefusal } from "./closed";
import { holdWords } from "./hold-unit";
import { serverWords } from "./server-address";

/** How long a hold waits for the start lock: longer than a controller's run holds it. */
const LOCK_WAIT_SECONDS = 300;

/**
 * Whose hold it is, whenever it began: a promotion of the database `what`, a move of `what`, or the
 * credential rotation whose plan's hash is `what`, which says no time.
 */
export interface Holder {
  by: "promotion" | "move" | "rotation";
  what: string;
  /** The command that goes on with the operation, and so ends its hold. */
  again: string;
}

/**
 * What {@link takeHold} did: `new` when this run took the hold, `ours` when an earlier run of the
 * same operation left it, `silent` when the server did not answer, so it may hold or not.
 */
export type HoldTaken = "new" | "ours" | "silent";

/** Something else holds the app or is at work on it, or `refuseNew` said no: no hold was taken. */
export class HeldByOtherError extends OpsCrewError {}

/** The start of every script: the app's folder and its start lock (exit 75 while something has it). */
function locked(plan: DeployPlan, action: "take" | "release"): string[] {
  return [
    `# opscrew: ${action} the app's hold`,
    "set -eu",
    `cd ${appDir(plan)}`,
    "exec 7>.start.lock",
    `flock -w ${LOCK_WAIT_SECONDS} 7 || exit 75`,
  ];
}

const lineOf = (holder: Holder, since: string): string =>
  holdLine(holder.by, holder.by === "rotation" ? holder.what : `${holder.what}:${since}`);

/** The sh `case` pattern of `holder`'s hold, whenever it began. */
const ours = (holder: Holder): string =>
  holder.by === "rotation"
    ? shellQuote(lineOf(holder, ""))
    : `${shellQuote(`${holder.by} ${holder.what}:`)}*`;

/** Runs `script` on `shell`, turning a busy or failing server into what the user can do. */
async function underLock(
  deps: Pick<PhaseDeps, "redactor">,
  shell: MoveShell,
  script: readonly string[],
  what: { failed: string; again: string; flags?: string; maySilent?: boolean },
) {
  const result = await shell.remote.run("sh -s", {
    input: `${script.join("\n")}\n`,
    timeoutMs: (LOCK_WAIT_SECONDS + 30) * 1000,
  });
  const where = serverWords(shell.name);
  if (result.exitCode === 75) {
    const benchmark = await runningBenchmark(shell.remote);
    if (benchmark !== undefined) {
      throw new ServerBusyError(
        `${what.failed} on ${where}: a benchmark is at work there`,
        benchmarkRunning(benchmark),
        `Wait until it ends, or stop it with \`opscrew benchmark --stop ${benchmark.run}${shell.name === APP_SERVER ? "" : ` --server-name ${shell.name}`}${what.flags ?? ""}\`, then run \`${what.again}\` again.`,
      );
    }
    throw new HeldByOtherError(
      "PHASE_PRECONDITION",
      `${what.failed} on ${where}: a deploy, a snapshot or the autoscaler is at work there`,
      { hint: `Wait until it ends, then run \`${what.again}\` again.` },
    );
  }
  const silent = result.exitCode === 255 || result.timedOut === true;
  if (silent && what.maySilent === true) return "silent" as const;
  if (silent || (result.exitCode !== 0 && result.exitCode !== 76)) {
    // What ssh says may name the server's address.
    const detail = replaceNames(failureDetail(result, deps.redactor), [shell.remote.host], where);
    throw new OpsCrewError("COMMAND_FAILED", `${what.failed} on ${where}${detail}`, {
      hint: `Check that ${where} is on and reachable, then run \`${what.again}\` again.`,
    });
  }
  return result;
}

/**
 * Holds the app on `shell`'s server for `holder`, unless something else holds it. With `stopped`,
 * the app also counts as stopped there from now on ({@link STOPPED_MARKER}), unless it does
 * already: every controller waits for that marker, those of earlier versions too, until a deploy
 * starts the app or {@link releaseHold} says it runs.
 * @throws HeldByOtherError when something else holds the app or has its lock, ServerBusyError when
 * that is a benchmark, and OpsCrewError
 * `COMMAND_FAILED` when the server fails, or doesn't answer without `maySilent`.
 */
export async function takeHold(
  deps: Pick<PhaseDeps, "redactor"> & Partial<Pick<PhaseDeps, "paths">>,
  shell: MoveShell,
  plan: DeployPlan,
  holder: Holder,
  o: {
    since: string;
    flags: string;
    maySilent?: boolean;
    stopped?: boolean;
    /** What an app closed for maintenance (feature 107) stops, in words: no new hold is taken then. */
    refuseClosed?: string;
    /** The sh test, in the app's folder, that refuses a new hold with these words (`kept`: its own too). */
    refuseNew?: { test: string; message: string; hint: string; kept?: true };
  },
): Promise<HoldTaken> {
  /** One file written in one step. */
  const write = (file: string, text: string) => [
    `tmp=$(mktemp ${file}.XXXXXX)`,
    `printf '%s\\n' ${shellQuote(text)} > "$tmp"`,
    `mv -f "$tmp" ${file}`,
    `sync -f ${file} 2> /dev/null || true`,
  ];
  const refuses =
    o.refuseNew === undefined ? [] : [`  if ${o.refuseNew.test}; then echo refused; exit 76; fi`];
  const result = await underLock(
    deps,
    shell,
    [
      ...locked(plan, "take"),
      "umask 077",
      `if ${holdTest()}; then`,
      `  held=$(head -n 1 ${HOLD_FILE})`,
      `  case "$held" in ${ours(holder)}) said=ours ;; *) printf 'held %s\\n' "$held"; exit 76 ;; esac`,
      ...(o.refuseNew?.kept === true ? refuses : []),
      "else",
      ...(o.refuseClosed === undefined
        ? []
        : [`  if ${closedTest()}; then echo closed; exit 76; fi`]),
      ...refuses,
      ...[
        `mkdir -p "$(dirname ${HOLD_FILE})"`,
        ...write(HOLD_FILE, lineOf(holder, o.since)),
        "said=new",
      ].map((line) => `  ${line}`),
      "fi",
      ...(o.stopped === true
        ? [
            `if [ ! -f ${STOPPED_MARKER} ]; then`,
            ...write(STOPPED_MARKER, stoppedText(holder, o.since)).map((line) => `  ${line}`),
            "fi",
          ]
        : []),
      'echo "$said"',
    ],
    {
      failed: "Could not hold the app",
      again: holder.again,
      flags: o.flags,
      ...(o.maySilent === undefined ? {} : { maySilent: o.maySilent }),
    },
  );
  if (result === "silent") return result;
  if (result.exitCode === 76) {
    if (o.refuseClosed !== undefined && result.stdout.trim() === "closed") {
      throw closedRefusal(o.refuseClosed, o.flags);
    }
    if (o.refuseNew !== undefined && result.stdout.trim() === "refused") {
      const { message, hint } = o.refuseNew;
      throw new HeldByOtherError("PHASE_PRECONDITION", message, { hint });
    }
    const line = result.stdout
      .trim()
      .replace(/^held ?/, "")
      .trim();
    const { who, end } =
      deps.paths === undefined
        ? describeHold(parseHold(line), o.flags)
        : await holdWords({ ...deps, paths: deps.paths }, parseHold(line), o.flags);
    throw new HeldByOtherError(
      "PHASE_PRECONDITION",
      `${who} holds the app on ${serverWords(shell.name)}`,
      { hint: end },
    );
  }
  return result.stdout.trim() === "ours" ? "ours" : "new";
}

/**
 * When `holder`'s hold on `shell`'s server began, as its line says (read-only); `undefined` without
 * one, or without the app's folder there.
 * @throws OpsCrewError `COMMAND_FAILED` when the server doesn't answer or can't say, never taken
 * for one without a hold.
 */
export async function heldSince(
  shell: MoveShell,
  plan: DeployPlan,
  holder: Holder,
): Promise<string | undefined> {
  const line = await readHold(shell, plan, ours(holder), holder.again);
  const mine = lineOf(holder, "");
  return line.startsWith(mine) ? line.slice(mine.length) : undefined;
}

/**
 * The hold of the rotation `name` on `shell`'s server, whichever run took it: that run's id where the
 * hold says one (read-only); `undefined` without such a hold, or without the app's folder there.
 * @throws OpsCrewError as {@link heldSince} does.
 */
export async function heldByNamed(
  shell: MoveShell,
  plan: DeployPlan,
  name: NamedRotation,
  again: string,
): Promise<{ run?: string } | undefined> {
  const line = shellQuote(holdLine("rotation", name));
  const hold = parseHold(await readHold(shell, plan, `${line} | ${line}:*`, again));
  const found = hold.by === "rotation" ? namedHoldOf(hold.id) : undefined;
  if (found?.name !== name) return undefined;
  return found.run === undefined ? {} : { run: found.run };
}

/** The first line of the hold on `shell`'s server when it matches the sh `case` `pattern`, else "". */
async function readHold(
  shell: MoveShell,
  plan: DeployPlan,
  pattern: string,
  again: string,
): Promise<string> {
  const read = await shell.remote.run("sh -s", {
    input: [
      "# opscrew: read the app's hold",
      `cd ${appDir(plan)} 2> /dev/null || { [ ! -d ${appDir(plan)} ]; exit; }`,
      `if ${holdTest()}; then`,
      `  case "$(head -n 1 ${HOLD_FILE})" in ${pattern}) head -n 1 ${HOLD_FILE} ;; esac`,
      "fi",
      "",
    ].join("\n"),
    timeoutMs: 60_000,
  });
  if (read.exitCode !== 0 || read.timedOut === true) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read on ${serverWords(shell.name)} whether something holds the app`,
      { hint: `Check that the server answers, then run \`${again}\` again.` },
    );
  }
  return read.stdout.trim();
}

/**
 * Before a hold's approval: refuses while the app has no folder on `shell`'s server yet, which its
 * first deploy makes and a hold needs (read-only).
 * @throws OpsCrewError `PHASE_PRECONDITION` without one, `COMMAND_FAILED` when the server can't say.
 */
export async function requireAppFolder(
  deps: Pick<PhaseDeps, "paths">,
  shell: MoveShell,
  plan: DeployPlan,
  again: string,
): Promise<void> {
  const read = await shell.remote.run("sh -s", {
    input: `# opscrew: look for the app's folder\n[ -d ${appDir(plan)} ] || echo none\n`,
    timeoutMs: 60_000,
  });
  if (read.exitCode !== 0 || read.timedOut === true) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not look for the app's folder on ${serverWords(shell.name)}. Nothing was changed.`,
      { hint: `Check that the server answers, then run \`${again}\` again.` },
    );
  }
  if (read.stdout.trim() !== "none") return;
  const { root, environment, app } = deps.paths;
  const provision = `opscrew provision${await commandFlags(root, environment, app)}`;
  const noun = gitPlatformByCicdProvider(plan.cicd.provider).texts.changeRequestNoun;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} was never deployed: it has no folder on ${serverWords(shell.name)} yet, and this rotation keeps deploys away there. Nothing was changed.`,
    {
      hint: `Deploy the app first: run \`${provision}\`, merge its ${noun} and let the deploy end. Then run \`${again}\` again.`,
    },
  );
}

/** The longest run id a stopped marker takes. */
const RUN_ID_MAX = 64;

/**
 * The run id that tells `holder`'s stopped marker from one of `opscrew stop`; one that would be too
 * long names a hash in place of the database.
 */
export function stoppedBy(holder: Holder): string {
  const id = `${holder.by}-${holder.what}`;
  return id.length <= RUN_ID_MAX ? id : `${holder.by}-${sha256Hex(holder.what).slice(0, 32)}`;
}

/**
 * What else than `opscrew stop` left a stopped marker, by its run id ({@link stoppedBy}):
 * - `promotion`: the app runs on under it, and only its controllers take it for stopped;
 * - `move`: a move to another Cloudflare account, whose deploy alone may start the app;
 * - `other`: anything else, such as the server of a lost move that answered again.
 */
export type OtherMarker = "promotion" | "move" | "other";

/** Whose stopped marker has this run id; undefined for `opscrew stop`'s own. */
export function otherMarker(runId: string): OtherMarker | undefined {
  if (new RegExp(`^${APP_CONTROL_RUN_ID_ERE}$`).test(runId)) return undefined;
  if (runId.startsWith("promotion-")) return "promotion";
  return runId === "move-cloudflare" ? "move" : "other";
}

function stoppedText(holder: Holder, since: string): string {
  return JSON.stringify(
    StoppedMarkerSchema.parse({
      stoppedAt: `${since.slice(0, 19)}Z`,
      runId: stoppedBy(holder),
    }),
  );
}

/**
 * Ends `holder`'s hold on `shell`'s server, with `since` only the one begun then; any other hold
 * stays, with `since` its marker too. While the hold is still there, `start`'s services are started first; with `runs`, the app
 * no longer counts as stopped when only {@link takeHold} said so.
 * @returns the services of `start` that Docker did not start.
 */
export async function releaseHold(
  deps: Pick<PhaseDeps, "redactor">,
  shell: MoveShell,
  plan: DeployPlan,
  holder: Holder,
  o: { since?: string; start?: readonly string[]; runs?: boolean } = {},
): Promise<string[]> {
  const mine = o.since === undefined ? ours(holder) : shellQuote(lineOf(holder, o.since));
  const result = await underLock(
    deps,
    shell,
    [
      ...locked(plan, "release"),
      ...(o.since === undefined
        ? []
        : [
            `if ${holdTest()}; then case "$(head -n 1 ${HOLD_FILE})" in ${mine}) ;; *) exit 0 ;; esac; fi`,
          ]),
      ...(o.runs === true
        ? [
            `if grep -qsF ${shellQuote(`"${stoppedBy(holder)}"`)} ${STOPPED_MARKER}; then rm -f ${STOPPED_MARKER}; fi`,
          ]
        : []),
      `if ${holdTest()}; then`,
      `  case "$(head -n 1 ${HOLD_FILE})" in ${mine})`,
      ...(o.start ?? []).map(
        (service) =>
          `    docker compose start ${service} > /dev/null 2>&1 || echo "not started ${service}"`,
      ),
      `    rm -f ${HOLD_FILE} ;;`,
      "  esac",
      "fi",
    ],
    { failed: "Could not end the hold of the app", again: holder.again },
  );
  return result === "silent"
    ? []
    : result.stdout.split(/\r?\n/).flatMap((line) => /^not started (\S+)$/.exec(line)?.[1] ?? []);
}
