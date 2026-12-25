/**
 * The hold of the finish's maintenance window (feature 100, ADR 0042's "one hold"): from before the
 * app stops until its settings point at B, or it runs on A again, `move cloudflare:<time>` holds
 * the app on its own server, so no controller, restore or `opscrew start` runs anything of it while
 * its bucket is copied. The copies the autoscaler starts and stops by itself are stopped under it,
 * since the user can't keep them stopped by hand. The app also counts as stopped there
 * (`.stopped`), which outlives the hold until the deploy on B's settings starts the app: only a
 * deploy may start a copy after the bucket's last changes were copied.
 *
 * An interrupted run leaves the hold, and running the finish again ends it, forward or back.
 */
import { readAppControl } from "@opscrew/connector-ssh-host";
import { listText, OpsCrewError } from "@opscrew/core";
import { appDir } from "@opscrew/iac-templates";
import { APP_SERVER } from "@opscrew/plan-schema";
import { idleServices } from "../app-control/plan";
import { failureReason } from "../destroy/deletion";
import { commandFlags } from "../environments/choice";
import { failureDetail } from "../move/app-env";
import { type RunningCopy, runningCopies, scaledCopies } from "../move/copies";
import { type MoveShell, moveShell } from "../move/shells";
import { serverWords } from "../shared";
import { type Holder, releaseHold, takeHold } from "../shared/app-hold";
import { environmentDeps, moveAudit } from "./texts";
import type { MoveEnvironment, MoveSession } from "./types";

/** A stopping copy may finish its job first, for at most 10 minutes (`stopGraceSeconds`). */
const STOP_TIMEOUT_MS = 12 * 60_000;

/** The window's hold of an app on servers. */
export interface WindowHold {
  /** Holds the app, then stops the copies the autoscaler runs. */
  begin(): Promise<void>;
  /** After a run that died: the app's server is held for this window, unless something else holds it. */
  keep(): Promise<void>;
  /** The settings point at B: the hold ends, and the deploy alone may start the app. */
  forward(): Promise<void>;
  /** The app runs on A: the copies this window stopped start again, then the hold ends. */
  back(): Promise<void>;
}

/**
 * The hold of the environment's window: `undefined` for an app in the user's Portainer, where no
 * controller and no second server runs it. `again` runs the finish again.
 */
export function windowHold(
  session: MoveSession,
  environment: MoveEnvironment,
  again: string,
): WindowHold | undefined {
  const { plan } = environment;
  if (plan.target.provider === "portainer") return undefined;
  const deps = environmentDeps(session, environment);
  const holder: Holder = { by: "move", what: "cloudflare", again };
  const scaled = scaledCopies(plan);
  const shell = (server: string) => moveShell(deps, plan, session.services, server);
  const audit = (action: string, server: string) =>
    moveAudit(deps, {
      kind: "remote-exec",
      action,
      target: `server ${server}`,
      decision: "approved",
    });
  const take = async (on: MoveShell, stopped: boolean) => {
    const { root, environment: name, app } = deps.paths;
    const flags = await commandFlags(root, name, app);
    const since = deps.clock.now().toISOString();
    await takeHold(deps, on, plan, holder, {
      since,
      flags,
      stopped,
      // The window's end starts the app and lets visitors in.
      refuseClosed: "move it to another Cloudflare account",
    });
    await audit("hold the app for the maintenance window", on.name);
  };
  return {
    begin: async () => {
      deps.reporter.step(`Holding ${plan.app.name}, so nothing starts it during the window`);
      await take(await shell(APP_SERVER), true);
      const running = await runningCopies(deps, plan, session.services, { again, noWayBack: true });
      for (const copy of scaledOf(scaled, running)) {
        const on = await shell(copy.server);
        await take(on, false);
        const services = copy.services.join(" ");
        deps.reporter.step(`Stopping ${listText(copy.services)} on ${serverWords(copy.server)}`);
        const result = await on.remote.run(
          `cd ${appDir(plan)} && docker compose stop ${services}`,
          { timeoutMs: STOP_TIMEOUT_MS },
        );
        if (result.exitCode !== 0 || result.timedOut === true) {
          throw new OpsCrewError(
            "COMMAND_FAILED",
            `Could not stop ${listText(copy.services)} on ${serverWords(copy.server)}${failureDetail(result, deps.redactor)}`,
            { hint: `Check that ${serverWords(copy.server)} is on and reachable.` },
          );
        }
        await audit(`stop ${services}`, copy.server);
      }
    },
    keep: async () => take(await shell(APP_SERVER), true),
    forward: async () => {
      for (const server of [...scaled.map((copy) => copy.server), APP_SERVER]) {
        await releaseHold(deps, await shell(server), plan, holder);
        await audit("end the maintenance window's hold", server);
      }
    },
    back: async () => {
      const app = await shell(APP_SERVER);
      // What the autoscaler had stopped before the window stays stopped.
      const facts =
        scaled.length === 0
          ? undefined
          : await readAppControl(app.remote, plan.app.name, { serverName: APP_SERVER });
      for (const { server, services } of scaled) {
        const idle = idleServices(facts, server, services);
        const start = services.filter((name) => !idle.includes(name));
        try {
          const failed = await releaseHold(deps, await shell(server), plan, holder, { start });
          if (failed.length > 0) {
            deps.reporter.warn(
              `${listText(failed)} did not start again on ${serverWords(server)}. As deploy there, run \`cd ${appDir(plan)} && docker compose start ${failed.join(" ")}\`; the next deploy starts it too.`,
            );
          }
          await audit("end the maintenance window's hold", server);
        } catch (error) {
          deps.reporter.warn(
            `${failureReason(error)}. ${listText(services)} may stay stopped and held there until \`${again}\` has run to its end.`,
          );
        }
      }
      await releaseHold(deps, app, plan, holder, { runs: true });
      await audit("end the maintenance window's hold", APP_SERVER);
    },
  };
}

/** What of `scaled` is among `running`, by server. */
function scaledOf(scaled: readonly RunningCopy[], running: readonly RunningCopy[]): RunningCopy[] {
  return running
    .map(({ server, services }) => ({
      server,
      services: services.filter((name) =>
        scaled.some((copy) => copy.server === server && copy.services.includes(name)),
      ),
    }))
    .filter((copy) => copy.services.length > 0);
}
