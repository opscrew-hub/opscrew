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
      ...(params.healthTimeoutSeconds === undefined
        ? {}
        : { healthTimeoutSeconds: Number(params.healthTimeoutSeconds) }),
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

/** What the autoscaler left on the app's server, for {@link autoscalerOutput}. */
export interface FakeAutoscaler {
  /** The copies that run beside `app`; absent: not reported. */
  active?: string[];
  /** Its scaled workers, as its state file holds them. */
  workers?: Record<string, unknown>[];
  /** Lines of its action log, oldest first. */
  actions?: {
    time: string;
    action: string;
    reason?: string;
    copies?: string[];
    /** The worker the line is about; absent: the web copies. */
    worker?: string;
    alertOwner?: boolean;
  }[];
  /** False: no recipe is installed (never approved, or removed). */
  installed?: false;
  /** When the last copy started or stopped. */
  lastScaleAt?: string;
  /** When its recipe was installed; absent: the server doesn't say. */
  installedAt?: string;
  /** The app is stopped on purpose, or held for a snapshot or a move. */
  held?: true;
  /** Parts of its recipe. */
  recipe?: Record<string, unknown>;
}

/** What the fixed controllers command prints on a server with an autoscaler. */
export function autoscalerOutput(o: FakeAutoscaler = {}): string {
  const mark = (name: string) => `==opscrew-controllers:${name}`;
  const state = {
    armed: true,
    cooldownSeconds: 300,
    ...(o.active === undefined ? {} : { activeStatelessCopies: o.active }),
    ...(o.lastScaleAt === undefined ? {} : { lastScaleAtMs: Date.parse(o.lastScaleAt) }),
    ...(o.workers === undefined ? {} : { workers: o.workers }),
  };
  return [
    mark("present"),
    mark("crash-loop-hash"),
    mark("autoscale-hash"),
    ...(o.installed === false ? [] : ["a".repeat(64)]),
    mark("crash-loop-state"),
    mark("autoscale-state"),
    JSON.stringify(state),
    mark("autoscale-recipe"),
    ...(o.recipe === undefined ? [] : [JSON.stringify(o.recipe)]),
    mark("paused-present"),
    mark("paused"),
    mark("active-copies"),
    ...(o.active ?? []),
    mark("actions"),
    ...(o.actions ?? []).map((a) =>
      JSON.stringify({
        time: a.time,
        controller: "autoscale",
        recipeHash: "a".repeat(64),
        action: a.action,
        reason: a.reason ?? "For a reason.",
        ...(a.copies === undefined ? {} : { copies: a.copies }),
        ...(a.alertOwner === undefined ? {} : { alertOwner: a.alertOwner }),
        holder: a.worker === undefined ? "app-1" : `app-1:${a.worker}`,
      }),
    ),
    ...(o.installedAt === undefined
      ? []
      : [mark("installed"), String(Date.parse(o.installedAt) / 1000)]),
    ...(o.held === true ? [mark("held"), "held"] : []),
    "",
  ].join("\n");
}
