/**
 * The app's containers that stop by themselves (ADR 0036, amendment of 2026-12-04): Docker's event
 * stream, read through the proxy, gives each death. One nobody asked for, outside a deploy, goes to
 * the dashboard as `container_event`, rate-limited; one during a deploy is kept for the deploy's
 * `deploy_telemetry`.
 */
import { constants } from "node:os";
import { redactKeyLines } from "@opscrew/core/key-lines";
import type { ContainerEvent, DockerApi } from "../docker/api";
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
 * `LIMITS.eventSeconds`, and `LIMITS.eventsPerHour` an hour in all. It counts, per service, the
 * events it held back since the last one sent.
 */
export class EventLimiter {
  private readonly last = new Map<string, number>();
  private sent: number[] = [];
  private readonly held = new Map<string, number>();

  /**
   * For an event of `service` at `now` (ms): the `suppressed` count to send with it, or
   * `undefined` when it is held back, and counted.
   */
  take(service: string, now: number): number | undefined {
    this.sent = this.sent.filter((at) => now - at < HOUR_MS);
    const last = this.last.get(service);
    const tooSoon = last !== undefined && now - last < LIMITS.eventSeconds * 1000;
    if (tooSoon || this.sent.length >= LIMITS.eventsPerHour) {
      this.held.set(service, (this.held.get(service) ?? 0) + 1);
      return undefined;
    }
    this.last.set(service, now);
    this.sent.push(now);
    const suppressed = this.held.get(service) ?? 0;
    this.held.delete(service);
    return suppressed;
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
  redact(text: string): string;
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
 * {@link ContainerWatch.death}.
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

  constructor(private readonly deps: WatchDeps) {}

  start(): void {
    void this.run();
  }

  close(): void {
    this.stopped.abort();
    this.stopRetry?.();
  }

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
    const suppressed = this.deps.limiter.take(event.service, this.deps.clock.now());
    if (suppressed === undefined) return;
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
      suppressed,
    };
    const lines = await this.stderrLines(event.name);
    const tail = fittingTail(lines, LIMITS.stderrTailBytes, (stderrTail) =>
      fits({ ...message, stderrTail }),
    );
    // Whole lines, unless the last one alone is longer.
    const cut = tail.length < lines.length && lines[lines.length - tail.length - 1] !== "\n";
    const newline = tail.indexOf("\n");
    const stderrTail = cut && newline !== -1 ? tail.slice(newline + 1) : tail;
    this.deps.outbox.push({ ...message, stderrTail });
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
  private async stderrLines(name: string): Promise<string> {
    const lines: string[] = [];
    try {
      await this.deps.refresh();
      const query = { tail: STDERR_LINES, stderrOnly: true };
      for await (const line of this.deps.docker.logs(name, query, this.stopped.signal)) {
        const text = line.capped ? this.deps.withoutSplitValue(line.text) : line.text;
        lines.push(this.deps.redact(text));
      }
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
