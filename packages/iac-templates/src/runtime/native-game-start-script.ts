import { type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";

/**
 * What a native game's agent adds for a game with a start script (issue #609, ADR 0043's amendment
 * of 2026-12-25). The game's unit runs the script through a root-owned helper of the approved host
 * plan, so the agent neither runs nor chooses it: it only waits longer for a start, and reads the
 * helper's record of the last one, which its own user may read, for its replies.
 */

/** How long the script may run (`START_SCRIPT_MINUTES` in `@opscrew/connector-ssh-host`). */
export const GAME_START_SCRIPT_MINUTES = 30;

/** Root's record of the game's last start (`startScriptStateDir`, `last-start`). */
export function gameLastStartPath(app: string): string {
  return `/var/lib/opscrew-gamesrv/${app}/last-start`;
}

/** Whether the plan's native game has a start script. */
export function hasStartScript(plan: DeployPlan | undefined): boolean {
  return plan !== undefined && linuxGsmOf(plan)?.startScript !== undefined;
}

/** The parser of the record, and why a start did not go through (top-level JavaScript). */
export const START_SCRIPT_READER = String.raw`
// The root-owned helper's record of the last start: key=value lines, an empty line, then the
// script's last lines when it failed. Undefined when it is missing or unreadable.
function parseLastStart(text) {
  const [head, ...rest] = text.split("\n\n");
  const map = new Map(head.trimEnd().split("\n").map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at), line.slice(at + 1)];
  }));
  const state = map.get("outcome");
  const script = map.get("script");
  const startedAt = map.get("started");
  const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
  if (!/^(?:running|ok|failed|timeout|refused|stopped)$/.test(state || "") ||
      !/^[A-Za-z0-9._/-]{1,100}$/.test(script || "") || !time.test(startedAt || "")) return undefined;
  const lines = rest.join("\n\n").trimEnd();
  return {
    state, script, startedAt,
    ...(time.test(map.get("ended") || "") ? { endedAt: map.get("ended") } : {}),
    ...(/^\d{1,3}$/.test(map.get("exit") || "") ? { exitCode: Number(map.get("exit")) } : {}),
    ...(/^[a-z-]{1,32}$/.test(map.get("reason") || "") ? { reason: map.get("reason") } : {}),
    ...(lines ? { lines: lines.split("\n").slice(-20) } : {}),
  };
}
const START_REFUSED = {
  changed: "differs from the one approved for this server. Run opscrew provision and approve it",
  "game-running": "did not run, because the game already runs outside its service. Stop that game on the server",
  server: "could not be prepared on the server. Check its free disk space",
};
function startScriptError({ state, script, exitCode, reason }) {
  const why = state === "failed" ? "failed with exit code " + exitCode + ". Fix what its last lines name"
    : state === "timeout" ? "ran longer than ${GAME_START_SCRIPT_MINUTES} minutes and was stopped. Fix what holds it up"
    : state === "refused" ? START_REFUSED[reason] ?? "is not in the deployed release, or a file it reads is missing there. Run the deploy workflow"
    : "was stopped before it finished. Check the server";
  return "The game was not started: its start script " + script + " " + why + ", then start the game again.";
}
`;

/** Inside `createAgent`: the last start with its lines masked, and a failed start's reply. */
export const START_SCRIPT_AGENT = String.raw`  function lastStart(token) {
    try {
      const last = parseLastStart(read("/var/lib/opscrew-gamesrv/" + app + "/last-start", false));
      return last?.lines ? { ...last, lines: maskKeyLines(redact(last.lines.join("\n"), token).split("\n")) } : last;
    } catch {
      return undefined;
    }
  }
  // Only a record of this request's own start says why it failed. The record counts whole seconds.
  function withStartScript(result, entry, since, token) {
    const last = result.ok ? undefined : lastStart(token);
    if (!last || last.state === "ok" || Date.parse(last.startedAt) < Math.floor(since / 1000) * 1000) return result;
    entry.startScript = last.state;
    if (last.exitCode !== undefined) entry.startScriptExit = last.exitCode;
    return { ...result, error: startScriptError(last), startScript: last };
  }
`;

/** In a working `status` reply: a script that never finished counts as interrupted. */
export const START_SCRIPT_STATUS = `          const last = lastStart(token);
          if (last) {
            const cut = last.state === "running" && result.status !== "activating";
            result = { ...result, startScript: cut ? { ...last, state: "interrupted" } : last };
          }
`;
