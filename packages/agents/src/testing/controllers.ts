import {
  type AutoscaleFacts,
  autoscaleServiceDropInText,
  autoscaleTimerDropInText,
  type CrashLoopFacts,
  crashLoopServiceDropInText,
  crashLoopTimerDropInText,
  type HostPlan,
} from "@opscrew/connector-ssh-host";
import { sha256Hex } from "@opscrew/core";

const file = (sha256: unknown, mode = "644") => ({ mode, owner: "root", sha256: String(sha256) });

/** The parameters of the controller's step in `plan`, and what both controllers install alike. */
function installed(plan: HostPlan, id: "crash-loop" | "autoscale") {
  const params = plan.steps.find((step) => step.id === id)?.params;
  if (params === undefined) throw new Error(`the host plan has no ${id} step`);
  return {
    params,
    shared: {
      version: Number(params.scriptVersion),
      script: file(params.scriptSha256, "755"),
      bundle: file(params.bundleSha256),
      service: file(params.serviceSha256),
      timer: file(params.timerSha256),
    },
    instance: {
      app: String(params.app),
      recipe: file(params.recipeSha256),
      timer: { enabled: true, active: true },
    },
    dropIn: {
      app: String(params.app),
      recipeSha256: String(params.recipeSha256),
      bundleSha256: String(params.bundleSha256),
      nodeImage: String(params.nodeImage),
    },
  };
}

/** What inspection reads once `plan`'s crash-loop controller is installed: its step is in place. */
export function installedCrashLoopFacts(plan: HostPlan): CrashLoopFacts {
  const { params, shared, instance, dropIn } = installed(plan, "crash-loop");
  const timer = crashLoopTimerDropInText(instance.app, Number(params.timerIntervalSec));
  return {
    ...shared,
    instances: [
      {
        ...instance,
        dropIn: file(sha256Hex(crashLoopServiceDropInText(dropIn))),
        timerDropIn: file(sha256Hex(timer)),
        paused: false,
        disarmed: false,
      },
    ],
  };
}

/** As {@link installedCrashLoopFacts}, for the autoscaling controller of web copies alone. */
export function installedAutoscaleFacts(plan: HostPlan): AutoscaleFacts {
  const { params, shared, instance, dropIn } = installed(plan, "autoscale");
  const service = autoscaleServiceDropInText({
    ...dropIn,
    copyKeySha256: String(params.copyKeySha256),
    workers: false,
  });
  const timer = autoscaleTimerDropInText(instance.app, Number(params.timerIntervalSec));
  return {
    ...shared,
    instances: [
      {
        ...instance,
        dropIn: file(sha256Hex(service)),
        timerDropIn: file(sha256Hex(timer)),
      },
    ],
  };
}
