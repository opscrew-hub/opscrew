/** Fake servers for the tests of `opscrew start`, `stop` and `restart`. */
import {
  type AppControlContainer,
  type ClosedMarker,
  containersFingerprint,
  type StoppedMarker,
} from "@opscrew/connector-ssh-host";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { noOtherApps } from "../../testing";

/** What one fake server has, and how it ends what it is asked. */
export interface FakeServerState {
  containers: AppControlContainer[];
  marker?: StoppedMarker | "unreadable";
  /** `.maintenance`, and the page the proxy shows (feature 107). */
  closed?: ClosedMarker | "unreadable";
  closedPage?: string;
  /** Its app's site or OpsCrew's programs there don't know a closed app. */
  old?: "site" | "programs";
  /**
   * Ends the step of `opscrew maintenance` whose script has this text, before it does anything or,
   * with `after`, once it did it.
   */
  failStep?: { has: string; answer: CommandResult; after?: true };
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

/** One marker file, as `readAppControl` prints it. */
function markerLines(marker: object | "unreadable" | undefined): string[] {
  if (marker === undefined) return ["absent"];
  return marker === "unreadable" ? [marker] : ["present", JSON.stringify(marker)];
}

/** The answer to `readAppControl`. */
function readOutput(state: FakeServerState): string {
  const lines = ["===CONTAINERS==="];
  for (const c of state.containers) {
    lines.push(`${c.id}|${c.service}|${c.state}|${c.startedAt}|${c.image}`);
  }
  lines.push("===MARKER===", ...markerLines(state.marker));
  lines.push("===CLOSED===", ...markerLines(state.closed));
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

/** How the checks before a step of `opscrew maintenance` end it: its exit code, 0 to go on. */
function refusesStep(state: FakeServerState, command: string): number {
  if (state.marker !== undefined && command.includes("[ -f .stopped ]; then exit 80")) return 80;
  if (state.closed === undefined && command.includes("[ ! -f .maintenance ]; then exit 81")) {
    return 81;
  }
  const { closed } = state;
  const run = /^if ! grep -qF '"runId":"([^"]+)"' \.maintenance /m.exec(command)?.[1];
  if (run !== undefined && (typeof closed !== "object" || closed.runId !== run)) return 82;
  if (closed !== undefined && command.includes("[ -f .maintenance ]; then exit 82")) return 82;
  const approved = /!= ([0-9a-f]{64}) \]; then exit 77; fi$/m.exec(command)?.[1];
  if (approved !== undefined && approved !== containersFingerprint(state.containers)) return 77;
  const web = state.containers.find(({ service }) => service === "app")?.state;
  if (web !== "running" && command.includes('[ -n "$(docker compose ps -q app)" ]')) return 78;
  return 0;
}

/** What one step of `opscrew maintenance` does to the fake server. */
function maintain(state: FakeServerState, command: string, input: string | undefined): void {
  const set = (services: string, to: string) => {
    const named = services.split(" ");
    state.containers = state.containers.map((c) =>
      named.includes(c.service) ? { ...c, state: to } : c,
    );
  };
  const started = /^docker compose up -d --no-deps ([a-z0-9][a-z0-9 -]*)$/m.exec(command)?.[1];
  const stopped = /^docker compose stop ([a-z0-9 -]+)$/m.exec(command)?.[1];
  if (started !== undefined) set(started, "running");
  else if (stopped !== undefined) set(stopped, "exited");
  const marker = /^printf '%s\\n' '(\{"closedAt".*\})' > "\$_marker"$/m.exec(command)?.[1];
  if (marker !== undefined) {
    state.closed = JSON.parse(marker.replaceAll("'\\''", "'")) as ClosedMarker;
    if (input !== undefined) state.closedPage = sha256Hex(input);
  }
  if (/^ *(?:if .* then )?rm -f \.stopped(?:; fi)?$/m.test(command)) {
    set(/for _s in ([a-z0-9 -]+); do/.exec(command)?.[1] ?? "", "running");
    state.marker = undefined;
  }
  if (/^rm -f \.maintenance/m.test(command)) {
    state.closed = undefined;
    state.closedPage = undefined;
  }
}

/** The app's servers by address, and what each was asked, in order. */
export function makeFakeHostFactory(servers: Record<string, FakeServerState>) {
  const executed: { host: string; kind: "read" | "apply" | "step" | "other"; command: string }[] =
    [];
  const remote = (host: string): RemoteExec => {
    const state = servers[host];
    return {
      host,
      async run(command, options): Promise<CommandResult> {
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
        if (command.includes("maintenance.read")) {
          const page = state?.closedPage === undefined ? "" : `page ${state.closedPage}\n`;
          const old = state?.old === "programs" ? "old /usr/local/lib/opscrew/autoscale.sh\n" : "";
          const site = `site ${state?.old === "site" ? "old" : "ready"}\n`;
          return { exitCode: 0, stdout: `${old}${site}${page}end\n`, stderr: "" };
        }
        if (command.includes("maintenance.step")) {
          const refused = state === undefined ? 0 : refusesStep(state, command);
          if (refused !== 0) return { exitCode: refused, stdout: "", stderr: "" };
          executed.push({ host, kind: "step", command });
          if (state?.failStep !== undefined && command.includes(state.failStep.has)) {
            if (state.failStep.after) maintain(state, command, options?.input);
            return state.failStep.answer;
          }
          if (state !== undefined) maintain(state, command, options?.input);
          return { exitCode: 0, stdout: "", stderr: "" };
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
