import { GAME_RELEASE_WAITING_FILE, startScriptHelperPath } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { redactOutput } from "@opscrew/core";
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
  /** The game's memory limit, when the script used it up (`failed`, `reason` is `memory`). */
  memoryMb?: number;
  /** Its last lines when it failed, redacted. */
  lines?: string[];
}

/** What `opscrew status` finds of a native game's start script. */
export interface StartScriptState {
  /** The last run. */
  linuxGsmStartScript?: StartScriptStatus;
  /** When a deploy brought a script that waits for an approval; the last approved one runs. */
  linuxGsmStartScriptWaiting?: { deployedAt: string };
  /** The script an earlier plan approved, which still runs though the plan has none any more. */
  linuxGsmStartScriptLeft?: string;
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
  const memory = value("memory_mb", /^\d{1,9}$/);
  const last = rest.join("\n\n").trimEnd();
  return {
    state,
    script,
    startedAt,
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(exit === undefined ? {} : { exitCode: Number(exit) }),
    ...(reason === undefined ? {} : { reason }),
    ...(memory === undefined ? {} : { memoryMb: Number(memory) }),
    ...(last === "" ? {} : { lines: last.split("\n") }),
  };
}

/**
 * Reads the last run of the plan's start script over `shell`, as the deploy user, and whether a
 * newer one waits for an approval. For a plan without one: whether the server still runs an earlier
 * plan's. Nothing when the server doesn't answer.
 */
export async function readStartScriptStatus(
  shell: RemoteExec,
  plan: DeployPlan,
  redact: (text: string) => string,
): Promise<StartScriptState> {
  const app = plan.app.name;
  const ask = async (command: string) =>
    (await shell.run(command, { timeoutMs: 30_000 }).catch(() => undefined))?.stdout ?? "";
  if (linuxGsmOf(plan)?.startScript === undefined) {
    const approved = await ask(`${startScriptHelperPath(app)} approved 2>/dev/null || true`);
    const left = /^[0-9a-f]{64} ([A-Za-z0-9._/-]{1,100})(?: |\n|$)/.exec(approved)?.[1];
    return left === undefined ? {} : { linuxGsmStartScriptLeft: left };
  }
  // One line each for the service and the waiting release, then the record.
  const [active = "", waiting = "", ...record] = (
    await ask(
      `printf '%s\\n' "$(systemctl is-active ${linuxGsmService(plan)} 2>/dev/null)"; printf '%s\\n' "$(sed -n 3p /srv/apps/${app}/${GAME_RELEASE_WAITING_FILE} 2>/dev/null)"; cat /var/lib/opscrew-gamesrv/${app}/last-start 2>/dev/null || true`,
    )
  ).split("\n");
  const last = parseLastStart(record.join("\n"));
  const cut = last?.state === "running" && active.trim() !== "activating";
  return {
    ...(last === undefined
      ? {}
      : {
          linuxGsmStartScript: {
            ...last,
            ...(cut ? { state: "interrupted" as const } : {}),
            // Redacted together, since a private key spans lines, and cut only then: the first line
            // of a key, or the end of a secret, may be missing.
            ...(last.lines === undefined
              ? {}
              : {
                  lines: redactOutput(last.lines.join("\n"), redact)
                    .split("\n")
                    .map((line) => line.slice(0, 500)),
                }),
          },
        }),
    ...(TIME.test(waiting) ? { linuxGsmStartScriptWaiting: { deployedAt: waiting } } : {}),
  };
}

const REFUSED: Record<string, string> = {
  changed:
    "it differs from the one approved for this server. Run `opscrew provision` and approve it",
  "game-running":
    "the game already ran outside its service. Stop that game on the server, then start it again",
  server: "the server could not prepare it. Check the server's free disk space",
};

/** What `opscrew status` says of the start script. */
export function startScriptStatusLines(state: StartScriptState): string[] {
  const {
    linuxGsmStartScript: last,
    linuxGsmStartScriptWaiting: waiting,
    linuxGsmStartScriptLeft: left,
  } = state;
  return [
    ...(last === undefined ? [] : lastRunLines(last)),
    ...(waiting === undefined
      ? []
      : [
          `The start script or its list of files deployed at ${waiting.deployedAt} waits for your approval. Until then the server goes on with the last approved script and the files deployed with it, if it has them. Run \`opscrew provision\` from that commit and approve it`,
        ]),
    ...(left === undefined
      ? []
      : [
          `The server still runs ${left} before each start of the game, as an earlier plan approved, though the plan names no start script any more. Run \`opscrew provision\` to remove it`,
        ]),
  ];
}

function lastRunLines(status: StartScriptStatus): string[] {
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
        status.reason === "memory"
          ? `${status.memoryMb === undefined ? "ran out of memory" : `used up the game's memory limit of ${status.memoryMb} MB`} (let it use less, or give the game more memory)`
          : state === "timeout"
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
