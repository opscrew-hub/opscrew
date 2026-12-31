/**
 * One connection's session (contract, "Requests" and "Deploy progress"; ADR 0036's amendment of
 * 2026-12-04): `hello` first, then the dashboard's requests, the deploy's progress and its end's
 * telemetry, the containers' own restarts, and nothing once the connection closes.
 */
import { maskStartSecrets } from "@opscrew/core/start-secrets";
import type { ContainerInspect, DockerApi } from "../docker/api";
import { PROTOCOL_VERSION, parseDashboardMessage } from "../protocol";
import type { Connection, Incoming, SessionHandlers } from "../ws/client";
import type { AgentConfig } from "./env";
import { ContainerWatch, type EventLimiter } from "./events";
import type { AgentFiles, Clock, HostMemory } from "./io";
import { ProgressFollower } from "./progress";
import type { EnvRedaction } from "./redaction";
import { Requests } from "./requests";
import { stoppedByAutoscaling } from "./scaling";
import { Outbox } from "./send";
import { deployEnd } from "./telemetry";

/** How often `.deploy-progress` is checked. */
const PROGRESS_POLL_MS = 1000;

/** The answer to a binary message. */
export const BINARY_REFUSAL = "That message is binary; send one JSON object as a text message.";

export interface SessionDeps {
  config: Pick<
    AgentConfig,
    "app" | "environment" | "opscrew" | "project" | "services" | "scaled" | "game"
  >;
  /** `hello.agent`. */
  agentVersion: string;
  docker: DockerApi;
  hostMemory(): HostMemory;
  redaction: Pick<EnvRedaction, "redact" | "refresh" | "withoutSplitValue">;
  files: AgentFiles;
  clock: Clock;
  /** The `container_event` rate limit and the events it holds, shared by the agent's connections. */
  limiter: EventLimiter;
}

/** Starts the session on a new connection: it sends `hello` before anything else. */
export function startSession(deps: SessionDeps, connection: Connection): SessionHandlers {
  const { config, clock } = deps;
  const outbox = new Outbox(connection, deps.redaction.redact);
  // LinuxGSM or a game can print its start command, whose parameters can hold a password that is in
  // no env file. Only a game's own lines: the rule hides the rest of a line, the safe side. A game
  // runs in the service OPSCREW_GAME_SERVICE names, or in a container whose own environment sets
  // GAMESERVER, as LinuxGSM's image does: a game in Docker often has no `gameServer` in the plan.
  const runsGame = (service: string, inspected: Pick<ContainerInspect, "game">) =>
    service === config.game || inspected.game === true;
  const redactLine = (game: boolean, text: string) =>
    deps.redaction.redact(game ? maskStartSecrets(text) : text);
  const scaled = config.scaled ?? [];
  const stopped = async (service: string) =>
    scaled.includes(service) ? stoppedByAutoscaling(deps.files, service) : undefined;
  const requests = new Requests({
    docker: deps.docker,
    hostMemory: deps.hostMemory,
    project: config.project,
    services: config.services,
    scales: scaled.length > 0,
    stoppedByAutoscaling: stopped,
    clock,
    outbox,
    refresh: () => deps.redaction.refresh(),
    runsGame,
    redactLine,
    withoutSplitValue: deps.redaction.withoutSplitValue,
  });
  outbox.sendNow({
    v: PROTOCOL_VERSION,
    type: "hello",
    agent: deps.agentVersion,
    app: config.app,
    environment: config.environment,
    opscrew: config.opscrew,
    services: [...config.services],
  });
  const refresh = () => deps.redaction.refresh();
  const watch = new ContainerWatch({
    docker: deps.docker,
    clock,
    outbox,
    limiter: deps.limiter,
    deploying: () => progress.deploying(),
    stoppedByAutoscaling: stopped,
    refresh,
    runsGame,
    redactLine,
    withoutSplitValue: deps.redaction.withoutSplitValue,
  });
  // A failed deploy's output can hold a game's last lines among its own, whichever container
  // printed them: always masked as a game's.
  const ending = { files: deps.files, refresh, redact: (text: string) => redactLine(true, text) };
  const progress = new ProgressFollower(
    deps.files,
    () => clock.now(),
    (m) => outbox.push(m),
    (lines) => {
      void deployEnd(ending, lines, watch.death).then((messages) => {
        for (const message of messages) outbox.push(message);
      });
    },
  );
  // The events wait for the progress's first read, which tells whether a deploy runs.
  void progress.start().then(() => watch.start());
  const stopPolling = clock.every(PROGRESS_POLL_MS, () => void progress.poll());

  return {
    message(incoming: Incoming): void {
      if (incoming.kind === "binary") {
        const message = BINARY_REFUSAL;
        outbox.sendNow({ v: PROTOCOL_VERSION, type: "error", code: "bad_request", message });
        return;
      }
      const parsed = parseDashboardMessage(incoming.text);
      if (!parsed.ok) {
        outbox.sendNow(parsed.error);
        return;
      }
      const request = parsed.message;
      if (request.type === "ping") {
        outbox.sendNow({ v: PROTOCOL_VERSION, type: "pong", id: request.id });
      } else if (request.type === "cancel") {
        requests.cancel(request.id);
      } else if (request.type === "status") {
        requests.status(request);
      } else {
        requests.logs(request);
      }
    },
    closed(): void {
      stopPolling();
      watch.close();
      requests.closeAll();
      outbox.close();
    },
    drained(): void {
      outbox.drained();
    },
  };
}
