/**
 * A native LinuxGSM game's systemd unit stopped and started around a restore of the data it uses
 * (feature 093): its state read as the login, the stop and the start as root the way the login
 * already becomes root ({@link HostPrivilege}). It adds no standing permission: `opscrew restore`
 * runs it only under its own hash-approved plan, which names the unit and the stop.
 */
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { HOLD_FILE, OpsCrewError } from "@opscrew/core";
import { APPS_DIR } from "./constants";
import { linuxGsmUnitName } from "./linuxgsm";
import { linesOf } from "./parse";
import { callOptions, dockerRootCommand, type HostPrivilege, rootCall } from "./privilege";
import { asLogin, buildScript, FAIL_FUNCTION, shellQuote } from "./shell";

/**
 * What the game does: `running` (also when systemd doesn't count its tasks), `stopped` (also when
 * its unit is still active after the game's last process ended), `changing` (its unit starts or
 * stops now) or `updating` (the game agent's update runs, which starts the game when it ends).
 */
export type NativeGameState = "running" | "stopped" | "changing" | "updating";

/** The guard's file among the unit's drop-ins ({@link guardLines}). */
const GUARD_NAME = "opscrew-restore.conf";

/** How long a stop may take, as the game agent's own. */
const STOP_TIMEOUT_MS = 5 * 60_000 + 30_000;
/** How long a start may take: LinuxGSM's start can check for updates first. */
const START_TIMEOUT_MS = 10 * 60_000;

/**
 * The drop-in that a restore's stop adds to the game's unit: while a restore holds the app, nothing
 * starts the game, a reboot included. It says so to systemd without disabling the unit, so a unit
 * its owner disabled or enabled stays as it is, and once the hold is gone it changes nothing. `+`
 * reads the hold as root: the game's own user can't.
 */
function guardLines(app: string): string[] {
  return [
    "# OpsCrew: the game stays stopped while an unfinished restore holds the app.",
    "[Service]",
    `ExecCondition=+/bin/sh -c '! head -n 1 ${APPS_DIR}/${app}/${HOLD_FILE} 2>/dev/null | grep -qx restore'`,
  ];
}

/** The fixed scripts, exported so that tests run them. */
export function nativeGameUnitScripts(app: string): Record<"state" | "stop" | "start", string> {
  const params = { UNIT: linuxGsmUnitName(app) };
  const guarded = {
    ...params,
    GUARD_DIR: `/etc/systemd/system/${linuxGsmUnitName(app)}.d`,
  };
  return {
    state: buildScript(
      "native-game-state",
      { ...params, UPDATE: `opscrew-game-update-${app}.service` },
      `update=$(systemctl show -p ActiveState --value "$UPDATE")
unit=$(systemctl show -p ActiveState --value "$UNIT")
tasks=$(systemctl show -p TasksCurrent --value "$UNIT")
printf 'update %s\\nunit %s\\ntasks %s\\n' "$update" "$unit" "$tasks"`,
    ),
    stop: buildScript(
      "native-game-stop",
      guarded,
      `${FAIL_FUNCTION}
file="$GUARD_DIR/${GUARD_NAME}"
{ mkdir -p "$GUARD_DIR" && printf '%s\\n' ${guardLines(app).map(shellQuote).join(" ")} > "$file.new" && chmod 0644 "$file.new" && mv -f "$file.new" "$file" && systemctl daemon-reload; } ||
  fail "OpsCrew could not keep $UNIT from starting during the restore."
systemctl stop "$UNIT" || fail "systemd could not stop $UNIT (see: journalctl -u $UNIT)."
case "$(systemctl show -p ActiveState --value "$UNIT")" in
  inactive | failed) ;;
  *) fail "$UNIT is still active after its stop." ;;
esac`,
    ),
    start: buildScript(
      "native-game-start",
      guarded,
      `${FAIL_FUNCTION}
if [ -e "$GUARD_DIR/${GUARD_NAME}" ]; then
  { rm -f "$GUARD_DIR/${GUARD_NAME}" && systemctl daemon-reload; } || fail "OpsCrew could not let $UNIT start again."
  rmdir "$GUARD_DIR" 2>/dev/null || true
fi
verb=start
if [ "$(systemctl show -p ActiveState --value "$UNIT")" = active ] && [ "$(systemctl show -p TasksCurrent --value "$UNIT")" = 0 ]; then
  verb=restart # Its last process ended, but systemd still calls it active: a start does nothing.
fi
systemctl "$verb" "$UNIT" || fail "systemd could not start $UNIT (see: journalctl -u $UNIT)."
state=$(systemctl show -p ActiveState --value "$UNIT")
tasks=$(systemctl show -p TasksCurrent --value "$UNIT")
if [ "$state" != active ] || [ "$tasks" = 0 ]; then
  fail "$UNIT started, but the game does not run (see: journalctl -u $UNIT)."
fi`,
    ),
  };
}

/** `remote.run`, a login that throws as one that did not answer. */
async function answered(run: Promise<CommandResult>): Promise<CommandResult> {
  return run.catch((error: unknown) => ({ exitCode: 255, stdout: "", stderr: String(error) }));
}

/** The plain error of a script that failed: its own `opscrew: ` line, else that it did not answer. */
function failure(result: CommandResult, what: string): OpsCrewError {
  if (result.exitCode === 255 || result.timedOut === true) {
    return new OpsCrewError(
      "COMMAND_FAILED",
      `The game's server did not answer in time, so OpsCrew could not ${what}.`,
      { hint: "Check that it is on and reachable (`opscrew status`), then try again." },
    );
  }
  const said = linesOf(result.stderr)
    .filter((line) => line.startsWith("opscrew: "))
    .map((line) => line.slice("opscrew: ".length))
    .join(" ");
  return new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not ${what} (exit code ${result.exitCode})${said === "" ? "." : `: ${said}`}`,
    { hint: "Fix what it names, then try again." },
  );
}

/** What the game of `app` does now, read as the login; nothing changes. */
export async function readNativeGame(remote: RemoteExec, app: string): Promise<NativeGameState> {
  const result = await answered(
    remote.run(asLogin(nativeGameUnitScripts(app).state), { timeoutMs: 60_000 }),
  );
  const read = (name: string) => new RegExp(`^${name} (.*)$`, "m").exec(result.stdout)?.[1]?.trim();
  const unit = read("unit");
  if (result.exitCode !== 0 || unit === undefined || unit === "") {
    throw failure(result, "see whether the game runs");
  }
  if (["active", "activating", "deactivating", "reloading"].includes(read("update") ?? "")) {
    return "updating";
  }
  if (unit === "active") return read("tasks") === "0" ? "stopped" : "running";
  return unit === "inactive" || unit === "failed" ? "stopped" : "changing";
}

/**
 * Stops or starts the game's unit as root and checks that it did.
 * @throws OpsCrewError `COMMAND_FAILED` when it did not, or the server did not answer.
 */
export async function setNativeGame(
  remote: RemoteExec,
  app: string,
  action: "stop" | "start",
  root: { privilege: HostPrivilege; rootImage?: string },
): Promise<void> {
  const call = rootCall(
    root.privilege,
    nativeGameUnitScripts(app)[action],
    undefined,
    root.rootImage,
  );
  const timeoutMs = action === "stop" ? STOP_TIMEOUT_MS : START_TIMEOUT_MS;
  const result = await answered(remote.run(call.command, callOptions(call, timeoutMs)));
  if (result.exitCode !== 0 || result.timedOut === true)
    throw failure(result, `${action} the game`);
}

/**
 * The command that does `action` by hand on that server, for the way its login becomes root. A
 * start is a `restart`: it also starts a stopped unit, and one that systemd still calls active
 * after the game ended, which a `start` leaves as it is.
 */
export function nativeGameCommand(
  app: string,
  action: "stop" | "start",
  root: { privilege: HostPrivilege | "sudo-password" | "none"; rootImage?: string },
): string {
  const command = `systemctl ${action === "start" ? "restart" : action} ${linuxGsmUnitName(app)}`;
  if (root.privilege === "docker" && root.rootImage !== undefined) {
    return dockerRootCommand(root.rootImage)
      .replace(" -i ", " ")
      .replace(/sh -s$/, command);
  }
  return root.privilege === "root" ? command : `sudo ${command}`;
}
