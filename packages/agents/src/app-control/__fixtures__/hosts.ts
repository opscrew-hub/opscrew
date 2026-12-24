/** Fake servers for the tests of `opscrew start`, `stop` and `restart`. */
import type { AppControlContainer, StoppedMarker } from "@opscrew/connector-ssh-host";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { noOtherApps } from "../../testing";

/** What one fake server has, and how it ends what it is asked. */
export interface FakeServerState {
  containers: AppControlContainer[];
  marker?: StoppedMarker | "unreadable";
  locked?: boolean;
  held?: string;
  activeCopies?: string[];
  activeWorkers?: Record<string, string[]>;
  /** `pool.slots`, for an app with a pool. */
  poolSlots?: string;
  controllers?: { autoscale?: number; crashLoop?: number };
  unreachable?: boolean;
  failApplyExit?: number;
  sudo?: boolean;
  onStopMutateId?: string;
  /** The answers to `stop-all` for the copies on created servers, the last one again (100). */
  stopAll?: CommandResult[];
}

/** The answer to `readAppControl`. */
function readOutput(state: FakeServerState): string {
  const lines = ["===CONTAINERS==="];
  for (const c of state.containers) {
    lines.push(`${c.id}|${c.service}|${c.state}|${c.startedAt}|${c.image}`);
  }
  lines.push("===MARKER===");
  if (state.marker === undefined) {
    lines.push("absent");
  } else if (state.marker === "unreadable") {
    lines.push("unreadable");
  } else {
    lines.push("present", JSON.stringify(state.marker));
  }
  lines.push("===LOCK===", state.locked ? "held" : "free");
  lines.push("===HELD===", state.held ? `held ${state.held}` : "none");
  lines.push("===ACTIVE_COPIES===");
  if (state.activeCopies === undefined) {
    lines.push("absent");
  } else {
    lines.push("present", ...state.activeCopies);
  }
  lines.push(
    "===ACTIVE_WORKERS===",
    ...Object.entries(state.activeWorkers ?? {}).map(([name, on]) => `${name} ${on.join(" ")}`),
  );
  lines.push("===POOL_COPIES===");
  if (state.poolSlots !== undefined) lines.push("present", ...state.poolSlots.split("\n"));
  lines.push("===CONTROLLERS===");
  if (state.controllers?.autoscale !== undefined) {
    lines.push(`autoscale=${state.controllers.autoscale}`);
  }
  if (state.controllers?.crashLoop !== undefined) {
    lines.push(`crash-loop=${state.controllers.crashLoop}`);
  }
  lines.push("===END===", "");
  return lines.join("\n");
}

/** The app's servers by address, and what each was asked, in order. */
export function makeFakeHostFactory(servers: Record<string, FakeServerState>) {
  const executed: { host: string; kind: "read" | "apply" | "other"; command: string }[] = [];
  const remote = (host: string): RemoteExec => {
    const state = servers[host];
    return {
      host,
      async run(command): Promise<CommandResult> {
        if (state?.unreachable) {
          return { exitCode: 255, stdout: "", stderr: "ssh: connect timed out", timedOut: false };
        }
        if (command.includes("id -u")) {
          return {
            exitCode: 0,
            stdout: state?.sudo ? "sudo\n" : "root\n",
            stderr: "",
            timedOut: false,
          };
        }
        if (command.includes("app-control.read")) {
          executed.push({ host, kind: "read", command });
          return {
            exitCode: 0,
            stdout: readOutput(state ?? { containers: [] }),
            stderr: "",
            timedOut: false,
          };
        }
        if (command.includes("app-control.apply")) {
          executed.push({ host, kind: "apply", command });
          if (state?.failApplyExit !== undefined) {
            return {
              exitCode: state.failApplyExit,
              stdout: state.failApplyExit === 78 ? "failed-step 1\n" : "",
              stderr: "",
              timedOut: false,
            };
          }
          if (state !== undefined) {
            if (command.includes("docker compose stop")) {
              state.containers = state.containers.map((c) => ({
                ...c,
                state: "exited",
                ...(state.onStopMutateId !== undefined ? { id: state.onStopMutateId } : {}),
              }));
            }
            if (command.includes("docker compose start")) {
              state.containers = state.containers.map((c) => ({ ...c, state: "running" }));
            }
            if (command.includes("rm -f .stopped")) {
              state.marker = undefined;
            }
            if (command.includes("mktemp .stopped")) {
              state.marker = { stoppedAt: "2026-12-11T10:00:00Z", runId: "local-1234567890ab" };
            }
          }
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        }
        executed.push({ host, kind: "other", command });
        const said = state?.stopAll;
        if (command.includes(" stop-all") && said !== undefined) {
          const next = said.length > 1 ? said.shift() : said[0];
          return next ?? { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };
  };
  return { remote, executed };
}

/** A look for other apps on the app's server that finds none. */
export function otherAppsStub(remote: (host: string) => RemoteExec) {
  return {
    remote,
    inspect: async () => noOtherApps(),
  };
}
