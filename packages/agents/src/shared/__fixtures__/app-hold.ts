import type { CommandResult } from "@opscrew/contracts";

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });

/**
 * One fake server's hold of the app, as `shared/app-hold.ts`'s scripts take and release it, and the
 * autoscaler's lists on it as `readAppControl` reads them. (`app-hold.test.ts` runs the scripts.)
 */
export class FakeHold {
  /** The hold's line (`""` is a restore's), unless nothing holds the app. */
  line: string | undefined;
  /** The app has its folder there, which its first deploy makes. */
  folder = true;
  /** The app counts as stopped (`.stopped`), by this marker's text. */
  stopped: string | undefined;
  /** The app's services that run there, as Docker says. */
  services: () => Iterable<string> = () => [];
  /** The autoscaler's lists. */
  active: { copies?: string[]; workers?: Record<string, string[]> } = {};

  constructor(
    private readonly on: (step: "hold" | "release") => void = () => undefined,
    /** Each service a release starts. */
    private readonly start: (service: string) => void = () => undefined,
  ) {}

  /** The answer to a command of the hold or of `readAppControl`; `undefined` to any other. */
  answer(command: string, input = ""): CommandResult | undefined {
    if (input.includes("read the app's hold")) {
      const mine = /in '([^']+)'/.exec(input)?.[1] ?? "?";
      return ok(this.line?.startsWith(mine) === true ? `${this.line}\n` : "");
    }
    if (input.includes("look for the app's folder")) return ok(this.folder ? "" : "none\n");
    if (input.includes("take the app's hold")) return this.take(input);
    if (input.includes("release the app's hold")) return this.release(input);
    return `${input}${command}`.includes("app-control.read") ? ok(this.reading()) : undefined;
  }

  /** Whether a script's test refuses a hold (`takeHold`'s `refuseNew`). */
  refusesNew: (script: string) => boolean = () => false;

  private take(script: string): CommandResult {
    const line = /'((?:promotion|move|rotation) [^']+)' > "\$tmp"/.exec(script)?.[1];
    if (line === undefined) throw new Error("no line in the hold's script");
    // A rotation's hold says no time: it is the same line whenever it began.
    const ours = line.startsWith("rotation ")
      ? this.line === line
      : this.line?.startsWith(line.slice(0, line.indexOf(":") + 1)) === true;
    if (this.line !== undefined && !ours) {
      return { exitCode: 76, stdout: `held ${this.line}\n`, stderr: "" };
    }
    // Before the script's `else`, the test also asks about its own hold.
    const asks = !ours || (script.split("\nelse\n")[0] ?? "").includes("echo refused");
    if (asks && this.refusesNew(script)) return { exitCode: 76, stdout: "refused\n", stderr: "" };
    this.stopped ??= /'(\{"stoppedAt"[^']+)'/.exec(script)?.[1];
    if (ours) return ok("ours\n");
    this.line = line;
    this.on("hold");
    return ok("new\n");
  }

  private release(script: string): CommandResult {
    const mine = /in '([^']+)'/.exec(script)?.[1] ?? "?";
    // Only the hold begun at one time: with another, nothing changes.
    if (script.includes("exit 0") && this.line !== undefined && this.line !== mine) return ok();
    const marker = /grep -qsF '([^']+)'/.exec(script)?.[1];
    if (marker !== undefined && this.stopped?.includes(marker) === true) this.stopped = undefined;
    if (this.line?.startsWith(mine) === true) {
      for (const [, service = ""] of script.matchAll(/docker compose start (\S+)/g)) {
        this.start(service);
      }
      this.line = undefined;
    }
    this.on("release");
    return ok();
  }

  private reading(): string {
    const { copies, workers = {} } = this.active;
    return [
      "===CONTAINERS===",
      ...[...this.services()].map(
        (name) => `id-${name}|${name}|running|2026-10-11T09:00:00Z|shop:1`,
      ),
      "===MARKER===",
      ...(this.stopped === undefined ? ["absent"] : ["present", this.stopped]),
      ...["===LOCK===", "free"],
      ...["===HELD===", this.line === undefined ? "none" : `held ${this.line}`],
      ...["===ACTIVE_COPIES===", ...(copies === undefined ? ["absent"] : ["present", ...copies])],
      "===ACTIVE_WORKERS===",
      ...Object.entries(workers).map(([worker, on]) => `${worker} ${on.join(" ")}`),
      ...["===POOL_COPIES===", "===CONTROLLERS===", "===END===", ""],
    ].join("\n");
  }
}
