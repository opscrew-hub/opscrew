/**
 * Whether a release runs on the app's server, where the user releases the app (`environment.runner:
 * none`, feature 123): what a Git host's list of deploys is for an app with a pipeline. Nobody else
 * deploys it, so a command that changes the app or its data asks this, and never the Git host.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { durationText, OpsCrewError, realSleep } from "@opscrew/core";
import { releaseBusyScript } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { ProvisionServices } from "../provision/types";
import { deployWaitMs } from "./deploy-run";
import { pollUntil } from "./wait";

/** The time between two looks at the server's lock. */
const LOOK_MS = 10_000;

/** The release at work on the app's server, in words; `undefined` when none is. */
export async function runningRelease(
  remote: RemoteExec,
  plan: DeployPlan,
): Promise<string | undefined> {
  const { exitCode, stdout, timedOut } = await remote.run(releaseBusyScript(plan), {
    timeoutMs: 60_000,
  });
  const said = /^release=(none|-|[0-9a-f]{40,64})$/m.exec(stdout)?.[1];
  if (exitCode !== 0 || timedOut === true || said === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew could not read on the app's server whether a release runs there.",
      { hint: "Check that the server answers (`opscrew status`), then try again." },
    );
  }
  if (said === "none") return undefined;
  return said === "-"
    ? "a release that doesn't say its commit"
    : `a release of ${said.slice(0, 12)}`;
}

/** Waits until no release runs there; `o.outcome` says what is true when one still does. */
export async function waitForRelease(
  deps: Pick<PhaseDeps, "reporter">,
  plan: DeployPlan,
  remote: RemoteExec,
  waits: Pick<ProvisionServices, "sleep" | "now">,
  o: { outcome: string; again: string },
): Promise<void> {
  let last: string | undefined;
  const done = await pollUntil(
    async () => {
      const running = await runningRelease(remote, plan);
      if (running === undefined) return true;
      if (last === undefined) deps.reporter.step(`Waiting for ${running} to end`);
      last = running;
      return undefined;
    },
    {
      timeoutMs: deployWaitMs(plan),
      intervalMs: LOOK_MS,
      sleep: waits.sleep ?? realSleep,
      ...(waits.now === undefined ? {} : { now: waits.now }),
    },
  );
  if (done) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew waited ${durationText(deployWaitMs(plan))} for ${last} to end on the app's server, and it still runs. ${o.outcome}`,
    { hint: `Let it end, then run \`${o.again}\` again.` },
  );
}
