/**
 * A native LinuxGSM game around a restore of its database (feature 093). The game runs under
 * systemd, not in Compose, so `snapshot.sh hold` doesn't stop it: `opscrew restore` stops its unit
 * before the restore and starts it once the data is back, only when it ran, under the restore's own
 * approval, through the way the login already becomes root on that server. While the data may be
 * partly changed the game stays stopped, and the hold says that it ran, so the restore that puts
 * the last of that data back starts it again.
 */
import {
  type HostPrivilege,
  nativeGameCommand,
  probePrivilege,
  readNativeGame,
  setNativeGame,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { errorMessage, HOLD_FILE, OpsCrewError, parseHold } from "@opscrew/core";
import { IMAGES, linuxGsmService, START_LOCK } from "@opscrew/iac-templates";
import { APP_SERVER, linuxGsmOf } from "@opscrew/plan-schema";
import { NOTHING_CHANGED } from "../promote/shared";
import { loginShell } from "../shared/servers";
import type { ScriptHost } from "./hosts";
import { readHold } from "./other-hold";
import type { SnapshotRun } from "./run";

/** The game of a restore, as read before the approval. */
export interface NativeGame {
  unit: string;
  /**
   * What the restore does with it: `restart` a running one, `start` the one that an unfinished
   * restore stopped, or `leave` it stopped.
   */
  plan: "restart" | "start" | "leave";
  /** The commands that do it by hand on its server. */
  commands: { stop: string; start: string };
  remote: RemoteExec;
  root?: { privilege: HostPrivilege; rootImage?: string };
}

/** The refusal while the game's unit starts, stops or updates. */
function busy(unit: string, state: "changing" | "updating"): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${state === "updating" ? "The game's update runs" : `The game (${unit}) is starting or stopping`} on its server now, so OpsCrew can't stop it safely for the restore. ${NOTHING_CHANGED}`,
    { hint: "Wait until it has finished, then try again." },
  );
}

/**
 * The native game of `run`, read-only, before the restore's approval; `undefined` for any other app.
 * @throws OpsCrewError `PHASE_PRECONDITION` while it starts, stops or updates, and when it runs and
 * the login can't become root to stop it, with the command that does.
 */
export async function nativeGameOf(
  run: SnapshotRun,
  app: ScriptHost,
): Promise<NativeGame | undefined> {
  const { deps, plan, services } = run;
  if (app.local || linuxGsmOf(plan) === undefined) return undefined;
  const name = plan.app.name;
  const unit = linuxGsmService(plan);
  const { remote } = await loginShell(deps, plan, APP_SERVER, services);
  const state = await readNativeGame(remote, name);
  if (state === "changing" || state === "updating") throw busy(unit, state);
  const privilege = await probePrivilege(remote);
  const root = { privilege, rootImage: IMAGES.caddy.ref };
  const commands = {
    stop: nativeGameCommand(name, "stop", root),
    start: nativeGameCommand(name, "start", root),
  };
  const hold = parseHold((await readHold(run, app)) ?? "");
  const ran = hold.by === "restore" && hold.game === true;
  if (privilege === "none" || privilege === "sudo-password") {
    if (state === "running") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The game runs, and it must be stopped while its data is restored, but OpsCrew's login on its server can't become root to stop it. ${NOTHING_CHANGED}`,
        {
          hint: `Stop it there with \`${commands.stop}\` (as root, or a user who may use sudo), run the restore again, then start it with \`${commands.start}\`.`,
        },
      );
    }
    return { unit, plan: "leave", commands, remote };
  }
  return {
    unit,
    plan: state === "running" ? "restart" : ran ? "start" : "leave",
    commands,
    remote,
    root: { privilege, rootImage: IMAGES.caddy.ref },
  };
}

/**
 * Refuses before a restore onto a replacement server (a rebuilt PostgreSQL's), whose deployment is
 * still to come, while the game runs there. OpsCrew never brings a game there itself: the rebuild
 * needs the app's container, which a native game doesn't have. A plan changed by hand could.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export function requireGameStopped(game: NativeGame | undefined): void {
  if (game?.plan !== "restart") return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The game runs on the replacement server, and it must be stopped while its data is restored there. ${NOTHING_CHANGED}`,
    { hint: `Stop it there with \`${game.commands.stop}\`, then run the restore again.` },
  );
}

/** What the approval says of the game; `left` when an earlier restore's data stays unfinished. */
export function nativeGameLines(game: NativeGame, left: boolean): string[] {
  const { unit, plan, commands } = game;
  const partly =
    "If the restore fails and the data may be partly changed, the game stays stopped until that data is put back, also when that server reboots, and OpsCrew says how.";
  const stays = {
    restart: `The game stops: OpsCrew stops ${unit} before the restore, which disconnects its players. It stays stopped afterwards, also when that server reboots.`,
    start: `The game (${unit}) is stopped since an earlier restore that didn't finish, and stays stopped.`,
    leave: `The game (${unit}) is stopped, and stays stopped.`,
  }[plan];
  const starts = {
    restart: `The game stops: OpsCrew stops ${unit} before the restore, which disconnects its players, and starts it again once the data is back. It is down while the current data is copied and the snapshot is restored: usually a few minutes, longer for a large database. ${partly}`,
    start: `The game (${unit}) is stopped since an earlier restore that didn't finish. OpsCrew starts it again once the data is back. ${partly}`,
    leave: `The game (${unit}) is stopped, and OpsCrew leaves it stopped: start it after the restore with \`${commands.start}\` on its server.`,
  }[plan];
  return [
    left ? stays : starts,
    left
      ? "Deploys stay held too."
      : "Until the restore ends, a deploy that starts stops with an error and changes nothing: run it again afterwards.",
    "OpsCrew first copies the data as it is now, and puts that copy back if the restore fails.",
  ];
}

/** `action` on the game's unit, audited. */
async function setGame(run: SnapshotRun, game: NativeGame, action: "stop" | "start") {
  const { deps, plan } = run;
  if (game.root === undefined) throw new Error("no way to become root on the game's server");
  deps.reporter.step(
    action === "stop" ? "Stopping the game on the app's server" : "Starting the game again",
  );
  let done = false;
  try {
    await setNativeGame(game.remote, plan.app.name, action, game.root);
    done = true;
  } finally {
    await deps.audit
      .append({
        kind: "remote-exec",
        actor: "opscrew",
        action: `${action} the game for a restore`,
        target: `server ${APP_SERVER}`,
        decision: "approved",
        detail: `${game.unit}: ${done ? "done" : "failed"}`,
      })
      .catch((error: unknown) => {
        deps.reporter.warn(
          `OpsCrew could not write the game's ${action} in its audit log: ${deps.redactor.redact(errorMessage(error))}`,
        );
      });
  }
}

/**
 * Stops the game under the restore's hold as the approval said, after `note` recorded in that hold
 * that it ran. Returns whether the restore starts it at its end.
 * @throws OpsCrewError when it changed since the approval or did not stop: no data was changed yet.
 * One that did not stop is started again, unless an earlier restore's data must still go back
 * (`left`, in words).
 */
export async function stopNativeGame(
  run: SnapshotRun,
  game: NativeGame,
  note: () => Promise<void>,
  left?: string,
): Promise<boolean> {
  const state = await readNativeGame(game.remote, run.plan.app.name);
  if (state === "changing" || state === "updating") throw busy(game.unit, state);
  if (state === "running" && game.plan !== "restart") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The game (${game.unit}) started after the restore was planned with it stopped. ${NOTHING_CHANGED}`,
      { hint: "Run the restore again: its approval then says that the game stops." },
    );
  }
  if (state === "stopped") return game.plan === "start";
  await note();
  try {
    await setGame(run, game, "stop");
  } catch (error) {
    if (left !== undefined) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `${errorMessage(error)} So nothing was restored and no data was changed. OpsCrew did not start the game again: an earlier restore didn't finish, and its data must go back first. If the game still runs, stop it on its server with \`${game.commands.stop}\`.`,
        { hint: `Fix what it names, then finish the earlier restore. ${left}`, cause: error },
      );
    }
    const again = await setGame(run, game, "start").then(
      () => "The game runs.",
      () => `The game may be stopped now: start it on its server with \`${game.commands.start}\`.`,
    );
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${errorMessage(error)} So nothing was restored and no data was changed. ${again}`,
      { hint: "Fix what it names, then run the restore again.", cause: error },
    );
  }
  return true;
}

/** Starts the game again; the error, saying how to start it by hand, when it didn't start. */
export async function startNativeGame(
  run: SnapshotRun,
  game: NativeGame,
): Promise<OpsCrewError | undefined> {
  try {
    await setGame(run, game, "start");
    return undefined;
  } catch (error) {
    return new OpsCrewError(
      "COMMAND_FAILED",
      `The game did not start again: ${errorMessage(error)}`,
      {
        hint: `Fix what it names, then start the game on its server with \`${game.commands.start}\`.`,
        cause: error,
      },
    );
  }
}

/** `lines` run under the app's start lock, which a deploy or a rotation holds while it changes the app. */
function locked(lines: string): string {
  return `umask 077; mkdir -p .snapshots; exec 7> ${START_LOCK}; if ! flock -w 60 7; then echo "A deploy or another change of the app is running there." >&2; exit 1; fi; ${lines}`;
}

/** What the hold's first line says, for a `case` whose first branch is a restore's own (or none). */
const HOLDER = `case "$(head -n 1 ${HOLD_FILE} 2> /dev/null || true)" in "" | restore)`;

/**
 * What holds and releases the deploys of a native game's host without `snapshot.sh`: a restore's
 * hold, which the deploy workflow stops on. `hold` never replaces another's, and keeps what an
 * unfinished restore's says; `resume` never removes another's.
 */
export const MARKER_COMMANDS = {
  hold: locked(
    `${HOLDER} ;; *) echo "Something else holds the app." >&2; exit 1 ;; esac; if [ ! -f ${HOLD_FILE} ]; then : > ${HOLD_FILE}; fi`,
  ),
  resume: locked(`${HOLDER} rm -f ${HOLD_FILE} ;; esac; rmdir .snapshots 2> /dev/null || true`),
} as const;
