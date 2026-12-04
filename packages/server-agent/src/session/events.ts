/**
 * The app's containers that stop by themselves (ADR 0036, amendment of 2026-12-04): Docker's event
 * stream, read through the proxy, gives each death. One nobody asked for, outside a deploy, goes to
 * the dashboard as `container_event`, rate-limited; one during a deploy is kept for the deploy's
 * `deploy_telemetry`.
 */
import type { ContainerEvent, DockerApi } from "../docker/api";
import { type AgentMessage, LIMITS, PROTOCOL_VERSION } from "../protocol";
import type { Clock, StopTimer } from "./io";
import type { Outbox } from "./send";
import { type Death, fits, fittingTail } from "./telemetry";

type EventMessage = Extract<AgentMessage, { type: "container_event" }>;

const HOUR_MS = 60 * 60 * 1000;

/**
 * How long after a `kill` a container's death counts as asked for: `docker stop`, `docker compose
 * restart`, `down` or `rm -f` send one, then wait their grace period (10 s unless set) before the
 * death.
 */
const KILL_MS = 2 * 60 * 1000;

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
  /** Reads the env files again where they changed; throws when one can't be read. */
  refresh(): Promise<void>;
  redact(text: string): string;
  /** A capped line's text without the end where the cap could have cut a value to mask. */
  withoutSplitValue(text: string): string;
}

/**
 * Follows Docker's events for one connection, from {@link ContainerWatch.start} until
 * {@link ContainerWatch.close}, opening the stream again {@link RETRY_MS} after Docker ends or
 * fails it. A death within {@link KILL_MS} of a `kill` was asked for (a deploy's, a rollback's or
 * the user's own `docker compose`) and is left alone; so is every death while a deploy runs, the
 * last of which is kept in {@link ContainerWatch.death}.
 */
export class ContainerWatch {
  /** The last of the app's containers that stopped by itself while a deploy ran. */
  death: Death | undefined;
  private readonly kills = new Map<string, number>();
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
      this.kills.set(event.id, event.at);
      return;
    }
    if (event.action === "oom") {
      this.ooms.add(event.id);
      return;
    }
    const killed = this.kills.get(event.id);
    this.kills.delete(event.id);
    const oom = this.ooms.delete(event.id);
    // `restart` (docker restart): it runs again, and its death came after the kill.
    if (event.action === "restart") return;
    if (killed !== undefined && event.at - killed < KILL_MS) return;
    const inspected = await this.deps.docker.inspect(event.name).catch(() => undefined);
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
    } catch {
      return "";
    }
    return lines.join("\n");
  }
}
