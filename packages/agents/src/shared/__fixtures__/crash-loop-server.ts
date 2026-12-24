import type { RemoteExec } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";

const MARK = "==opscrew-controllers:";

/** `plan` with its crash-loop rollback on. */
export function withCrashLoop(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    scaling: {
      ...plan.scaling,
      crashLoopRollback: { app: plan.app.name, environment: plan.environment?.name ?? "prod" },
    },
  });
}

/** The controller's reason for the rollback {@link CrashLoopServer.goBack} records. */
export const CRASH_REASON = "The web container restarted 4 times in 120 seconds.";

/** The controller's reason in {@link CrashLoopServer.stuck}. */
export const STUCK_REASON = "Schema compatibility not established.";

/**
 * The app's server with a crash-loop controller: which image `.env` names and what the controller
 * recorded, as the fixed read-only command prints them. `commands` has each command it was sent.
 */
export class CrashLoopServer {
  image: string | undefined;
  /** `.release`, which only a deploy or rollback that passed its checks there writes. */
  release: { digest: string; outcome: string } | "unreadable" | undefined;
  pause: Record<string, string> | undefined;
  state: Record<string, unknown> = { armed: true, disarmed: false, rolledBackReleases: [] };
  actions: Record<string, unknown>[] = [];
  exitCode = 0;
  /** Thrown instead of an answer, with the server's address in it. */
  error: ((host: string) => Error) | undefined;
  readonly commands: string[] = [];

  /** `digest` is the image it runs, of `repository`. */
  constructor(
    digest: string,
    readonly repository = "ghcr.io/acme/shop",
  ) {
    this.finish(digest);
  }

  /** A deploy of `digest` passed its checks on the server. */
  finish(digest: string): void {
    this.image = `${this.repository}@${digest}`;
    this.release = { digest: this.image, outcome: "finished" };
  }

  /** A deploy of `digest` with `recreate` wrote `.env`; its checks still run, or failed. */
  start(digest: string): void {
    this.image = `${this.repository}@${digest}`;
  }

  /** The release `digest` crashed, and the controller could not go back from it. */
  stuck(digest: string): void {
    this.actions = [
      ...this.actions,
      {
        time: "2026-12-21T08:00:00Z",
        controller: "crash-loop",
        recipeHash: "c".repeat(64),
        action: "stop-schema-unknown",
        reason: STUCK_REASON,
        from: `${this.repository}@${digest}`,
        holder: "run",
        alertOwner: true,
      },
    ];
  }

  /** The controller took `from` back to `to`: `.env`, the pause, its state and its log say so. */
  goBack(from: string, to: string): void {
    const at = "2026-12-20T10:00:00Z";
    const ref = (digest: string) => `${this.repository}@${digest}`;
    this.finish(to);
    this.pause = {
      fromDigest: ref(from),
      toDigest: ref(to),
      pausedAt: at,
      reason: "crash-loop-rollback",
    };
    this.state = {
      armed: false,
      disarmed: true,
      disarmedReason: `rolled back ${ref(from)} to ${ref(to)}`,
      lastRollbackAt: at,
      rolledBackReleases: [...(this.state.rolledBackReleases as string[]), ref(from)],
    };
    this.actions = [
      ...this.actions,
      {
        time: at,
        controller: "crash-loop",
        recipeHash: "c".repeat(64),
        action: "rollback-once",
        reason: CRASH_REASON,
        from: ref(from),
        to: ref(to),
        holder: "run",
        alertOwner: true,
      },
    ];
  }

  /** What `opscrew rollback --resume` leaves: armed and not paused, on the same image. */
  resume(): void {
    this.pause = undefined;
    this.state = {
      armed: true,
      disarmed: false,
      rolledBackReleases: this.state.rolledBackReleases,
    };
  }

  readonly remote = (host: string): RemoteExec => ({
    host,
    run: async (command) => {
      this.commands.push(command);
      if (this.error !== undefined) throw this.error(host);
      if (this.exitCode !== 0) return { exitCode: this.exitCode, stdout: "", stderr: "" };
      const lines = [
        `${MARK}present`,
        `${MARK}crash-loop-state`,
        JSON.stringify(this.state),
        ...(this.pause === undefined
          ? []
          : [`${MARK}paused-present`, "yes", `${MARK}paused`, JSON.stringify(this.pause)]),
        `${MARK}actions`,
        ...this.actions.map((action) => JSON.stringify(action)),
        `${MARK}image`,
        this.image ?? "",
        `${MARK}release`,
        ...(this.release === undefined
          ? []
          : [this.release === "unreadable" ? "unreadable" : JSON.stringify(this.release)]),
        "",
      ];
      return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
    },
  });
}
