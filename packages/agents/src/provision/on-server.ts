/**
 * What of the app is installed on its server though the plan doesn't have it any more (#668). The
 * server is what counts: this computer's own record of a controller exists only where it was
 * installed, and the committed plan no longer names one once its removal was merged.
 */
import {
  autoscaleRecipePath,
  autoscaleServiceDropInDir,
  autoscaleTimer,
  crashLoopControllersDir,
  crashLoopRecipePath,
  crashLoopServiceDropInDir,
  crashLoopTimer,
  linuxGsmUnitPath,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { errorText, isUserFacingError, orText, upperFirst } from "@opscrew/core";
import { type DeployPlan, onOneServer } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { deployShell } from "../status/certificates";
import { poolQuestion } from "./pool-from-here";
import type { NotChecked, ProvisionServices } from "./types";

/** What {@link leftOnServer} looks for, with its name for people. */
const PARTS = {
  crashLoop: "the crash-loop rollback",
  autoscale: "the autoscaler",
  linuxGsm: "a game server without Docker",
} as const;
type Part = keyof typeof PARTS;

/** Which of them may be on the server. */
export type OnServer = Record<Part, boolean>;

/** What the app's server answered to the one question of a run. */
export interface AppAnswer {
  /** Its shell as the deploy user; `undefined` when this computer has none. */
  shell: RemoteExec | undefined;
  stdout: string;
  /** Why it said nothing, when OpsCrew knows. */
  why?: string;
}

/** The timer's link when it is enabled, which any login may see. */
const enabledTimer = (timer: string) => `/etc/systemd/system/timers.target.wants/${timer}`;

/** Read-only, as any login: what of {@link PARTS} this app, and only this one, has on the server. */
export function installedQuestion(app: string): string {
  const paths: Record<Part, readonly string[]> = {
    crashLoop: [
      crashLoopRecipePath(app),
      crashLoopServiceDropInDir(app),
      enabledTimer(crashLoopTimer(app)),
    ],
    autoscale: [
      autoscaleRecipePath(app),
      autoscaleServiceDropInDir(app),
      enabledTimer(autoscaleTimer(app)),
    ],
    linuxGsm: [linuxGsmUnitPath(app)],
  };
  return [
    ...Object.entries(paths).map(
      ([part, each]) =>
        `if ${each.map((path) => `[ -e '${path}' ] || [ -L '${path}' ]`).join(" || ")}; then echo installed:${part}; fi`,
    ),
    // Nothing was found and nothing is hidden: only then is the answer "none".
    `if [ -d '${crashLoopControllersDir(app)}' ] && [ ! -x '${crashLoopControllersDir(app)}' ]; then echo installed:hidden; fi`,
    "echo installed:read",
  ].join("; ");
}

/**
 * Asks the app's server once in a run, however often it is called: what is installed there, and what
 * the removal of servers on demand needs to know ({@link poolQuestion}). `admin` is asked where the
 * deploy user can't log in from here, on a server of the user's.
 */
export function askApp(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    services: Pick<ProvisionServices, "remote">;
    admin?: RemoteExec | undefined;
  },
): () => Promise<AppAnswer> {
  const { plan, services, admin } = input;
  const { name } = plan.app;
  const ask = async (): Promise<AppAnswer> => {
    let shell: RemoteExec | undefined;
    try {
      shell = await deployShell(deps, plan, services);
      const remote = shell ?? admin;
      if (remote === undefined) {
        return { shell, stdout: "", why: "this computer has no address or deploy key for it" };
      }
      const command = `${poolQuestion(name)}; ${installedQuestion(name)}`;
      let stdout: string;
      try {
        ({ stdout } = await remote.run(command, { timeoutMs: 30_000 }));
      } catch (error) {
        // However the connection fails, the server didn't answer. A step that needs it says more.
        return { shell, stdout: "", why: deps.redactor.redact(errorText(error)) };
      }
      await deps.audit.append({
        kind: "remote-exec",
        actor: "opscrew",
        action: "look for controllers of the app that its plan doesn't have (read-only)",
        target: plan.target.provider === "own" ? "own server" : "server",
        decision: "allow",
      });
      return { shell, stdout };
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      return { shell, stdout: "", why: deps.redactor.redact(errorText(error)) };
    }
  };
  let answer: Promise<AppAnswer> | undefined;
  return () => {
    answer ??= ask();
    return answer;
  };
}

/**
 * `had`, what this computer or the committed plan says may be installed, with what the server says.
 * Asks only about what the plan doesn't have. When the server can't say, that is said, with
 * `--plan-only` in `notChecked`: it is never taken for "nothing there".
 */
export async function leftOnServer(
  deps: Pick<PhaseDeps, "reporter">,
  input: {
    plan: DeployPlan;
    had: OnServer;
    ask: () => Promise<AppAnswer>;
    notChecked?: NotChecked[];
  },
): Promise<OnServer> {
  const { plan, had, notChecked } = input;
  const { target, scaling } = plan;
  if (!onOneServer(target.provider)) return had;
  const own = target.provider === "own";
  const gone: OnServer = {
    // On a server of the user's, its own host plan reads and removes it.
    crashLoop: !own && scaling?.crashLoopRollback === undefined,
    // OpsCrew installs none where the deploy user can't log in from here.
    autoscale:
      scaling?.autoscale === undefined &&
      scaling?.workerAutoscale === undefined &&
      (target.provider !== "own" || target.access === "public"),
    // With a game in Docker, provision looks for the other kind anyway.
    linuxGsm: plan.gameServer === undefined,
  };
  const parts = (Object.keys(PARTS) as Part[]).filter((part) => gone[part] && !had[part]);
  if (parts.length === 0) return had;
  const { stdout, why } = await input.ask();
  const lines = new Set(stdout.split(/\r?\n/).map((line) => line.trim()));
  const found = { ...had };
  for (const part of parts) found[part] = lines.has(`installed:${part}`);
  const hidden = lines.has("installed:hidden");
  const unknown = lines.has("installed:read")
    ? parts.filter((part) => hidden && part !== "linuxGsm" && !found[part])
    : parts;
  if (unknown.length > 0) {
    const reason =
      why ?? (hidden ? "its login can't read the app's folder" : "the server didn't answer");
    const named = orText(unknown.map((part) => PARTS[part]));
    const what = `whether the server still has ${named}, which the plan doesn't have (${reason.replace(/\.$/, "")})`;
    if (notChecked !== undefined) {
      notChecked.push({
        text: upperFirst(what),
        plan: `the host plan that removes ${named}`,
        when: "if the server still has it",
      });
      deps.reporter.info(`OpsCrew couldn't look ${what}.`);
    } else {
      deps.reporter.warn(
        `OpsCrew couldn't look ${what}. If it does, it stays there and goes on working until a later \`opscrew provision\` can look.`,
      );
    }
  }
  return found;
}
