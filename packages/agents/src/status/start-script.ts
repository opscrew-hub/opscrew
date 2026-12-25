import type { RemoteExec } from "@opscrew/contracts";
import { linuxGsmService } from "@opscrew/iac-templates";
import { type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";

/** The last run of a native game's start script (issue #609), as the server recorded it. */
export interface StartScriptStatus {
  /**
   * `ok` when it finished, `failed` with its `exitCode`, `timeout`, `refused` when the server
   * didn't run it (`reason`), `stopped` or `interrupted` when it was cut short.
   */
  state: "running" | "ok" | "failed" | "timeout" | "refused" | "stopped" | "interrupted";
  script: string;
  startedAt: string;
  endedAt?: string;
  exitCode?: number;
  reason?: string;
  /** Its last lines when it failed, redacted. */
  lines?: string[];
}

const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const STATES = ["running", "ok", "failed", "timeout", "refused", "stopped"] as const;

/** Reads the helper's record: `key=value` lines, an empty line, then the script's last lines. */
export function parseLastStart(text: string): StartScriptStatus | undefined {
  const [head = "", ...rest] = text.split("\n\n");
  const map = new Map(
    head.split("\n").map((line) => {
      const at = line.indexOf("=");
      return [line.slice(0, at), line.slice(at + 1)] as const;
    }),
  );
  const value = (key: string, pattern: RegExp) => {
    const found = map.get(key);
    return found !== undefined && pattern.test(found) ? found : undefined;
  };
  const state = STATES.find((name) => name === map.get("outcome"));
  const script = value("script", /^[A-Za-z0-9._/-]{1,100}$/);
  const startedAt = value("started", TIME);
  if (state === undefined || script === undefined || startedAt === undefined) return undefined;
  const endedAt = value("ended", TIME);
  const exit = value("exit", /^\d{1,3}$/);
  const reason = value("reason", /^[a-z-]{1,32}$/);
  const last = rest.join("\n\n").trimEnd();
  return {
    state,
    script,
    startedAt,
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(exit === undefined ? {} : { exitCode: Number(exit) }),
    ...(reason === undefined ? {} : { reason }),
    ...(last === "" ? {} : { lines: last.split("\n") }),
  };
}

/**
 * Reads the last run of the plan's start script over `shell`, as the deploy user; `undefined` for a
 * plan without one, before its first run, and when the server doesn't answer.
 */
export async function readStartScriptStatus(
  shell: RemoteExec,
  plan: DeployPlan,
  redact: (text: string) => string,
): Promise<StartScriptStatus | undefined> {
  if (linuxGsmOf(plan)?.startScript === undefined) return undefined;
  const result = await shell
    .run(
      `systemctl is-active ${linuxGsmService(plan)} 2>/dev/null; cat /var/lib/opscrew-gamesrv/${plan.app.name}/last-start 2>/dev/null`,
      { timeoutMs: 30_000 },
    )
    .catch(() => undefined);
  if (result === undefined || result.exitCode !== 0) return undefined;
  const at = result.stdout.indexOf("\n");
  const last = parseLastStart(result.stdout.slice(at + 1));
  if (last === undefined) return undefined;
  const cut = last.state === "running" && result.stdout.slice(0, at).trim() !== "activating";
  return {
    ...last,
    ...(cut ? { state: "interrupted" as const } : {}),
    // Redacted together: a private key spans lines.
    ...(last.lines === undefined ? {} : { lines: redact(last.lines.join("\n")).split("\n") }),
  };
}

const REFUSED: Record<string, string> = {
  changed:
    "it differs from the one approved for this server. Run `opscrew provision` and approve it",
  "game-running":
    "the game already ran outside its service. Stop that game on the server, then start it again",
  server: "the server could not prepare it. Check the server's free disk space",
};

/** What `opscrew status` says of the last run. */
export function startScriptStatusLines(status: StartScriptStatus): string[] {
  const { state, script, startedAt } = status;
  const ended = status.endedAt ?? startedAt;
  const name = `Start script ${script}`;
  switch (state) {
    case "running":
      return [`${name}: running since ${startedAt}; the game starts when it has finished`];
    case "ok":
      return [`${name}: finished at ${ended}`];
    case "refused":
      return [
        `${name}: not run at ${ended}, so the game did not start: ${REFUSED[status.reason ?? ""] ?? "it, or a file it reads, is missing from the deployed release. Run the deploy workflow"}`,
      ];
    case "stopped":
    case "interrupted":
      return [`${name}: stopped before it finished (started at ${startedAt})`];
    default: {
      const why =
        state === "timeout"
          ? "ran longer than it may and was stopped"
          : `failed with exit code ${status.exitCode ?? "unknown"}`;
      const lines = status.lines ?? [];
      return [
        `${name}: ${why} at ${ended}, so the game did not start.${lines.length === 0 ? " `opscrew logs` shows what it printed" : " Its last lines:"}`,
        ...lines.map((line) => `  ${line}`),
      ];
    }
  }
}
