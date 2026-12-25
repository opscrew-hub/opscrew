/**
 * A native LinuxGSM game's systemd unit stopped and started around a restore of the data it uses
 * (feature 093): its state read as the login, the stop and the start as root the way the login
 * already becomes root ({@link HostPrivilege}). It adds no standing permission: `opscrew restore`
 * runs it only under its own hash-approved plan, which names the unit and the stop.
 */
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { linuxGsmUnitName, linuxGsmUnitPath } from "./linuxgsm";
import { linesOf } from "./parse";
import { callOptions, dockerRootCommand, type HostPrivilege, rootCall } from "./privilege";
import { removeRestoreGuard, restoreGuardThere, writeRestoreGuard } from "./restore-guard";
import { asLogin, buildScript, FAIL_FUNCTION } from "./shell";
import { START_SCRIPT_MINUTES } from "./start-script";

/**
 * What the game does: `running` (also when systemd doesn't count its tasks), `stopped` (also when
 * its unit is still active after the game's last process ended), `changing` (its unit starts or
 * stops now) or `updating` (the game agent's update runs, which starts the game when it ends).
 */
export type NativeGameState = "running" | "stopped" | "changing" | "updating";

/** How long a stop may take, as the game agent's own. */
const STOP_TIMEOUT_MS = 5 * 60_000 + 30_000;
/** How long a start may take: its start script (#609), then LinuxGSM, which can check for updates. */
const START_TIMEOUT_MS = (START_SCRIPT_MINUTES + 10) * 60_000;

/** What OpsCrew does to the unit; `guard` and `release` neither stop nor start the game. */
export type NativeGameAction = "guard" | "stop" | "start" | "release";

/**
 * The fixed scripts, exported so that tests run them: `guard` writes the drop-in that keeps the
 * unit from starting while a restore holds the app (`restore-guard.ts`), `release` deletes it, and
 * so does `start` before it starts the game.
 */
export function nativeGameUnitScripts(app: string): Record<"state" | NativeGameAction, string> {
  const params = { UNIT: linuxGsmUnitName(app) };
  const path = linuxGsmUnitPath(app);
  // Also when only systemd's reload is due, after one that failed: the inspection counts no port as
  // the game's until then.
  const release = `${FAIL_FUNCTION}
if ${restoreGuardThere(path)} || [ "$(systemctl show -p NeedDaemonReload --value "$UNIT")" = yes ]; then
  { ${removeRestoreGuard(path)} && systemctl daemon-reload; } || fail "OpsCrew could not let $UNIT start again."
fi`;
  return {
    state: buildScript(
      "native-game-state",
      { ...params, UPDATE: `opscrew-game-update-${app}.service` },
      `update=$(systemctl show -p ActiveState --value "$UPDATE")
unit=$(systemctl show -p ActiveState --value "$UNIT")
tasks=$(systemctl show -p TasksCurrent --value "$UNIT")
printf 'update %s\\nunit %s\\ntasks %s\\n' "$update" "$unit" "$tasks"`,
    ),
    guard: buildScript(
      "native-game-guard",
      params,
      `${FAIL_FUNCTION}
{ ${writeRestoreGuard(app, path)} && systemctl daemon-reload; } ||
  fail "OpsCrew could not keep $UNIT from starting during the restore."`,
    ),
    stop: buildScript(
      "native-game-stop",
      params,
      `${FAIL_FUNCTION}
systemctl stop "$UNIT" || fail "systemd could not stop $UNIT (see: journalctl -u $UNIT)."
case "$(systemctl show -p ActiveState --value "$UNIT")" in
  inactive | failed) ;;
  *) fail "$UNIT is still active after its stop." ;;
esac`,
    ),
    start: buildScript(
      "native-game-start",
      params,
      `${release}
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
    release: buildScript("native-game-release", params, release),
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

const DOING: Record<NativeGameAction, string> = {
  guard: "keep the game from starting during the restore",
  stop: "stop the game",
  start: "start the game",
  release: "let the game start again",
};

/**
 * Does `action` to the game's unit as root and checks that it did.
 * @throws OpsCrewError `COMMAND_FAILED` when it did not, or the server did not answer.
 */
export async function setNativeGame(
  remote: RemoteExec,
  app: string,
  action: NativeGameAction,
  root: { privilege: HostPrivilege; rootImage?: string },
): Promise<void> {
  const call = rootCall(
    root.privilege,
    nativeGameUnitScripts(app)[action],
    undefined,
    root.rootImage,
  );
  const timeoutMs = action === "start" ? START_TIMEOUT_MS : STOP_TIMEOUT_MS;
  const result = await answered(remote.run(call.command, callOptions(call, timeoutMs)));
  if (result.exitCode !== 0 || result.timedOut === true) throw failure(result, DOING[action]);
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
