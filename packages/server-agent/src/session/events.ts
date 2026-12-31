/**
 * The app's containers that stop by themselves (ADR 0036, amendment of 2026-12-04): Docker's event
 * stream, read through the proxy, gives each death. One nobody asked for, outside a deploy, goes to
 * the dashboard as `container_event`, rate-limited, with the newest one held back following once the
 * limit allows it; one during a deploy is kept for the deploy's `deploy_telemetry`.
 */
import { constants } from "node:os";
import { redactKeyLines } from "@opscrew/core/key-lines";
import type { ContainerEvent, ContainerInspect, DockerApi } from "../docker/api";
import { type AgentMessage, LIMITS, PROTOCOL_VERSION } from "../protocol";
import type { Clock, StopTimer } from "./io";
import type { Outbox } from "./send";
import { type Death, fits, fittingTail } from "./telemetry";

type EventMessage = Extract<AgentMessage, { type: "container_event" }>;

const HOUR_MS = 60 * 60 * 1000;

/**
 * How long after a `kill` a container's death counts as asked for, at least: `docker stop`, `docker
 * compose restart`, `down` or `rm -f` send one, then wait their grace period (10 s unless set)
 * before the death. A container with a longer one has {@link ContainerWatch.askedFor}.
 */
const KILL_MS = 2 * 60 * 1000;

/**
 * The longest stop grace period counted, whatever the container says: the longest a plan gives one,
 * so a wrong value can't hide crashes for hours. That is a PHP app's: its longest request
 * (`phpRequestTimeoutSeconds`, up to 3600) and 10 seconds. A worker's `stopGraceSeconds` ends at 600.
 */
const LONGEST_GRACE_MS = 3610 * 1000;

/** What Docker may take after the grace period to end the container and say so. */
const STOP_MARGIN_MS = 30 * 1000;

/** How long the watch waits before it opens Docker's event stream again. */
const RETRY_MS = 5000;

/** The stderr lines read for `stderrTail`. */
const STDERR_LINES = 50;

/**
 * The rate limit of `container_event`, for the agent's whole life: at most one per service in
 * `LIMITS.eventSeconds`, and `LIMITS.eventsPerHour` an hour in all. Per service, it counts the
 * events it held back since the last one sent and keeps the newest, so a container that died a few
 * times and then stopped is still told of. Each event sent stands for itself and its `suppressed`.
 */
export class EventLimiter {
  private readonly last = new Map<string, number>();
  private sent: number[] = [];
  /** Per service, in the order each began to wait. */
  private readonly held = new Map<string, { count: number; newest: EventMessage }>();
  /** Tells the open connection's watch that an event is held. */
  private wake: (() => void) | undefined;

  /** Calls `wake` at each event held from now on, in place of an earlier one, until stopped. */
  onHeld(wake: () => void): () => void {
    this.wake = wake;
    return () => {
      if (this.wake === wake) this.wake = undefined;
    };
  }

  /**
   * For an event of `service` at `now` (ms): the `suppressed` count to send with it, or `undefined`
   * when the limit is reached, and the event goes to {@link EventLimiter.hold}.
   */
  take(service: string, now: number): number | undefined {
    if (this.waitMs(service, now) > 0) return undefined;
    this.last.set(service, now);
    this.sent.push(now);
    const suppressed = this.held.get(service)?.count ?? 0;
    this.held.delete(service);
    return suppressed;
  }

  /**
   * Counts `message` as held back, and keeps it unless its service's held one is newer: a
   * connection that closed may hand its last event in after the next one's.
   */
  hold(message: EventMessage): void {
    const held = this.held.get(message.service);
    const newest = held !== undefined && held.newest.at > message.at ? held.newest : message;
    this.held.set(message.service, { count: (held?.count ?? 0) + 1, newest });
    this.wake?.();
  }

  /** The services with an event held, and how long until the limit lets each go. */
  due(now: number): { service: string; inMs: number }[] {
    return [...this.held.keys()].map((service) => ({ service, inMs: this.waitMs(service, now) }));
  }

  /**
   * `service`'s newest held event, to send now: it counts as sent, and its `suppressed` is the
   * others held with it. `undefined` when none is held or the limit is reached.
   */
  takeHeld(service: string, now: number): EventMessage | undefined {
    const held = this.held.get(service);
    if (held === undefined || this.take(service, now) === undefined) return undefined;
    return { ...held.newest, suppressed: held.count - 1 };
  }

  /**
   * How long until one more event of `service` may go; 0 when it may now. What was sent later than
   * `now` counts for nothing: the server's clock was set back since.
   */
  private waitMs(service: string, now: number): number {
    this.sent = this.sent.filter((at) => at <= now && now - at < HOUR_MS);
    const last = this.last.get(service);
    const minute = last === undefined || last > now ? 0 : last + LIMITS.eventSeconds * 1000 - now;
    const oldest = this.sent[this.sent.length - LIMITS.eventsPerHour];
    const hour = oldest === undefined ? 0 : oldest + HOUR_MS - now;
    return Math.max(0, minute, hour);
  }
}

export interface WatchDeps {
  docker: DockerApi;
  clock: Clock;
  outbox: Outbox;
  limiter: EventLimiter;
  /** Whether a deploy is running now: its restarts are its own. */
  deploying(): boolean;
  /** Whether autoscaling keeps `service` stopped here; `undefined` when unknown or not scaled. */
  stoppedByAutoscaling(service: string): Promise<boolean | undefined>;
  /** Reads the env files again where they changed; throws when one can't be read. */
  refresh(): Promise<void>;
  /** Whether `service`'s container, as Docker inspected it, runs a game. */
  runsGame(service: string, inspected: Pick<ContainerInspect, "game">): boolean;
  /** A line, masked; a game's also without the secrets among its start parameters. */
  redactLine(game: boolean, text: string): string;
  /** A capped line's text without the end where the cap could have cut a value to mask. */
  withoutSplitValue(text: string): string;
}

/**
 * Follows Docker's events for one connection, from {@link ContainerWatch.start} until
 * {@link ContainerWatch.close}, opening the stream again {@link RETRY_MS} after Docker ends or
 * fails it. A death within {@link ContainerWatch.askedFor} of a `kill` was asked for (a deploy's, a rollback's,
 * autoscaling's or the user's own `docker compose`) and is left alone; so is one of a worker that
 * autoscaling keeps stopped and Docker doesn't start again, whose `kill` an earlier connection may
 * have seen, and every death while a deploy runs, the last of which is kept in
 * {@link ContainerWatch.death}. While it is open it also sends each event the limiter holds, an
 * earlier connection's included, once the limit lets it go.
 */
export class ContainerWatch {
  /** The last of the app's containers that stopped by itself while a deploy ran. */
  death: Death | undefined;
  /** Per container sent a `kill`, until when its death counts as asked for. */
  private readonly askedUntil = new Map<string, number>();
  /** The containers sent their own stop signal, until they die. */
  private readonly askedToStop = new Set<string>();
  private readonly ooms = new Set<string>();
  private readonly stopped = new AbortController();
  private stopRetry: StopTimer | undefined;
  private stopHeld: StopTimer | undefined;
  private stopWaking: (() => void) | undefined;

  constructor(private readonly deps: WatchDeps) {}

  start(): void {
    // The connection may close before the progress's first read, which starts this.
    if (this.stopped.signal.aborted) return;
    this.stopWaking = this.deps.limiter.onHeld(this.sendHeld);
    this.sendHeld();
    void this.run();
  }

  close(): void {
    this.stopped.abort();
    this.stopRetry?.();
    this.stopHeld?.();
    this.stopWaking?.();
  }

  /** Sends each held event the limit lets go, then waits for the next one. */
  private readonly sendHeld = (): void => {
    this.stopHeld?.();
    this.stopHeld = undefined;
    const { limiter, clock, outbox } = this.deps;
    const now = clock.now();
    for (const { service } of limiter.due(now)) {
      const message = limiter.takeHeld(service, now);
      if (message !== undefined) outbox.push(message);
    }
    const waits = limiter.due(now).map(({ inMs }) => inMs);
    if (waits.length > 0) {
      this.stopHeld = clock.after(Math.min(...waits), this.sendHeld);
    }
  };

  private async run(): Promise<void> {
    try {
      for await (const event of this.deps.docker.events(this.stopped.signal)) {
        await this.handle(event);
      }
    } catch {
      // Docker failed or didn't answer: the stream opens again below.
    }
    if (this.stopped.signal.aborted) return;
    this.stopRetry = this.deps.clock.after(RETRY_MS, () => this.start());
  }

  private async handle(event: ContainerEvent): Promise<void> {
    if (event.action === "kill") {
      const asked = await this.askedFor(event);
      if (asked.stops) this.askedToStop.add(event.id);
      const until = event.at + asked.ms;
      this.askedUntil.set(event.id, Math.max(until, this.askedUntil.get(event.id) ?? 0));
      return;
    }
    if (event.action === "oom") {
      this.ooms.add(event.id);
      return;
    }
    const askedUntil = this.askedUntil.get(event.id);
    this.askedUntil.delete(event.id);
    const askedToStop = this.askedToStop.delete(event.id);
    const oom = this.ooms.delete(event.id);
    // `restart` (docker restart): it runs again, and its death came after the kill.
    if (event.action === "restart") return;
    if (askedUntil !== undefined && event.at < askedUntil) return;
    const inspected = await this.deps.docker.inspect(event.name).catch(() => undefined);
    // The list alone could hide a crash: it may be written just after this check, or be left as it
    // was while someone starts the worker by hand. When Docker can't say, a false alarm is better.
    const staysDown = inspected?.up === undefined ? askedToStop : !inspected.up;
    if (staysDown && (await this.deps.stoppedByAutoscaling(event.service)) === true) return;
    const oomKilled = oom || inspected?.oomKilled === true;
    const exit = event.exitCode === undefined ? {} : { exitCode: event.exitCode };
    if (this.deps.deploying()) {
      this.death = { service: event.service, ...exit, oomKilled, at: event.at };
      return;
    }
    const message: EventMessage = {
      v: PROTOCOL_VERSION,
      type: "container_event",
      service: event.service,
      kind: oomKilled ? "oom" : "restart",
      at: new Date(event.at).toISOString(),
      ...exit,
      restarts: inspected?.restarts ?? 0,
      image: event.image,
      ...(inspected?.startedAt !== undefined && { startedAt: inspected.startedAt }),
      stderrTail: "",
      suppressed: 0,
    };
    const lines = await this.stderrLines(event, inspected);
    const tail = fittingTail(lines, LIMITS.stderrTailBytes, (stderrTail) =>
      // Room for any count: how many it stands for is known only when it goes.
      fits({ ...message, stderrTail, suppressed: Number.MAX_SAFE_INTEGER }),
    );
    // Whole lines, unless the last one alone is longer.
    const cut = tail.length < lines.length && lines[lines.length - tail.length - 1] !== "\n";
    const newline = tail.indexOf("\n");
    const stderrTail = cut && newline !== -1 ? tail.slice(newline + 1) : tail;
    const { limiter, clock, outbox } = this.deps;
    // Held as well when the connection closed meanwhile: the next one, maybe open by now, sends it.
    const suppressed = this.stopped.signal.aborted
      ? undefined
      : limiter.take(event.service, clock.now());
    if (suppressed === undefined) {
      limiter.hold({ ...message, stderrTail });
    } else {
      outbox.push({ ...message, stderrTail, suppressed });
    }
  }

  /**
   * Whether `kill` sent the container its own stop signal, and how long after it the container's
   * death counts as asked for: its stop grace period, up to {@link LONGEST_GRACE_MS}, and a margin for that signal, never under {@link KILL_MS}. Another signal (a reload's `SIGHUP`)
   * asks for no stop, so it hides a crash no longer than that.
   */
  private async askedFor(kill: ContainerEvent): Promise<{ stops: boolean; ms: number }> {
    // Read now: a container removed right after its stop can't be inspected at its death.
    const inspected = await this.deps.docker.inspect(kill.name).catch(() => undefined);
    const stops =
      kill.signal === undefined || kill.signal === signalNumber(inspected?.stopSignal ?? "SIGTERM");
    if (!stops || inspected?.stopGraceSeconds === undefined) return { stops, ms: KILL_MS };
    const graceMs = Math.min(inspected.stopGraceSeconds * 1000, LONGEST_GRACE_MS);
    return { stops, ms: Math.max(KILL_MS, graceMs + STOP_MARGIN_MS) };
  }

  /** The container's last stderr lines, each masked; none when an env file can't be read. */
  private async stderrLines(
    { name, service }: { name: string; service: string },
    before: ContainerInspect | undefined,
  ): Promise<string> {
    const read: string[] = [];
    try {
      await this.deps.refresh();
      const query = { tail: STDERR_LINES, stderrOnly: true };
      for await (const line of this.deps.docker.logs(name, query, this.stopped.signal)) {
        read.push(line.capped ? this.deps.withoutSplitValue(line.text) : line.text);
      }
      // Asked again after the read: a deploy can have put a game behind the name meanwhile.
      // Docker couldn't say whether it runs a game: masked as a game's, the safe side.
      const after = await this.deps.docker.inspect(name).catch(() => undefined);
      const game = [before, after].some(
        (seen) => seen === undefined || this.deps.runsGame(service, seen),
      );
      const lines = read.map((text) => this.deps.redactLine(game, text));
      return redactKeyLines(lines.join("\n"));
    } catch {
      return "";
    }
  }
}

/** The real-time signals' first and last numbers, as Docker counts them on Linux. */
const RTMIN = 34;
const RTMAX = 64;

/**
 * A signal's number, from its number or its name as Docker accepts it: in either case, with or
 * without `SIG`, and the real-time ones counted from either end (`SIGRTMIN+3`, `SIGRTMAX-1`).
 */
function signalNumber(signal: string): number | undefined {
  if (/^\d+$/.test(signal)) return Number(signal);
  const name = signal.toUpperCase().replace(/^SIG/, "");
  const realTime = /^(?:RTMIN(?:\+(\d+))?|RTMAX(?:-(\d+))?)$/.exec(name);
  if (realTime) {
    return name.startsWith("RTMIN")
      ? RTMIN + Number(realTime[1] ?? 0)
      : RTMAX - Number(realTime[2] ?? 0);
  }
  return (constants.signals as Partial<Record<string, number>>)[`SIG${name}`];
}
