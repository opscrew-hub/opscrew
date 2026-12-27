/**
 * The parts of an app on a managed cloud, whether they say that it is stopped, and what
 * `opscrew provision` does then (feature 110).
 */
import type {
  ManagedAppPart,
  ManagedCloudConnector,
  ManagedCloudProviderId,
  ManagedRunningApp,
  ResourceChange,
} from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { cloudFacts } from "../clouds/facts";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import type { ManagedPlan } from "../provision/managed-plan";
import { managedCloudName, notReadText } from "./managed-cloud";

/** `the worker mailer`, for a user. */
export const partName = ({ kind, name }: Pick<ManagedAppPart, "kind" | "name">): string =>
  kind === "web"
    ? "the web process"
    : kind === "worker"
      ? `the worker ${name}`
      : `the schedule of the job ${name}`;

/**
 * Whether the app is stopped: its web process is there, and nothing that is there is on. An app whose
 * web process alone is off isn't: a stop that was cut off, or a change by hand, left that.
 */
export const appStopped = (parts: readonly ManagedAppPart[]): boolean =>
  parts.some(({ kind, state }) => kind === "web" && state === "off") &&
  parts.every(({ state }) => state !== "on");

/** What the state calls the app's compute, by the design's name of it. An EC2 host has a mark of its own. */
const COMPUTE_IN_STATE: Readonly<Record<string, string>> = {
  "ecs-fargate": "aws_ecs_service.app",
  "ecs-ec2": "aws_ecs_service.app",
  "lambda-web": "aws_lambda_function.app",
  "lightsail-containers": "aws_lightsail_container_service.app",
  "cloud-run": "google_cloud_run_v2_service.app",
  "compute-engine": "google_compute_instance.app",
  "container-apps": "azurerm_container_app.app",
  "app-service": "azurerm_linux_web_app.app",
  "vm-compose": "azurerm_linux_virtual_machine.app",
};

/** What an apply makes of the app that runs at once, whatever `stopped` says, by its type. */
const RUNS_AT_ONCE: Readonly<Record<string, string>> = {
  azurerm_container_app: "the worker",
  azurerm_container_app_job: "the job",
  azurerm_linux_web_app: "",
  azurerm_linux_virtual_machine: "",
  google_cloud_run_v2_service: "",
  google_compute_instance: "",
};

/**
 * What of a stopped app `changes` would start, for a user. Making or changing the scalable target of
 * Amazon ECS raises the service's count to its minimum, also while its scaling is suspended:
 * https://docs.aws.amazon.com/autoscaling/application/APIReference/API_RegisterScalableTarget.html
 */
function startedBy(changes: readonly ResourceChange[]): string[] {
  return changes.flatMap(({ address, type, name, action }) => {
    if (type === "aws_appautoscaling_target") {
      return action === "delete"
        ? []
        : ["the web process (a change of its autoscaling starts its smallest number of copies)"];
    }
    const what = RUNS_AT_ONCE[type];
    if (what === undefined || (action !== "create" && action !== "replace")) return [];
    if (name === "app") return ["the web process"];
    const key = /\["([^"]+)"\]$/.exec(address)?.[1];
    // OpsCrew's own tasks have no key, and run only when they are told to.
    return key === undefined || what === "" ? [] : [`${what} ${key}`];
  });
}

/** What a stopped app means for `opscrew provision`: {@link provisionOfStopped}. */
export interface ProvisionStop {
  /** For the engine's plan: the infrastructure's `stopped`. */
  readonly env: Readonly<Record<string, string>>;
  /** What the approval and the result say of it. */
  readonly texts: readonly string[];
  /**
   * @throws OpsCrewError when `plan`, saved earlier, was made while the app was not as it is now, or
   * when it would start some of an app that is stopped.
   */
  readonly requireKept: (plan: ManagedPlan) => void;
  /**
   * Looks again, once the plan is approved.
   * @throws OpsCrewError when a part was stopped or started meanwhile, or the cloud doesn't say.
   */
  readonly requireStill: () => Promise<void>;
}

/** Whether the plan's JSON says that it leaves the app stopped. */
function leavesStopped(planJson: unknown): boolean {
  const { variables } = (planJson ?? {}) as { variables?: { stopped?: { value?: unknown } } };
  return String(variables?.stopped?.value) === "true";
}

/** Whether the plan's JSON has it at all: files of an earlier OpsCrew don't, nor do Azure's. */
const knowsStopped = (planJson: unknown): boolean =>
  (planJson as { variables?: Record<string, unknown> } | undefined)?.variables?.stopped !==
  undefined;

/**
 * Reads whether the deployed app is stopped, so that an apply leaves it stopped and says so (feature
 * 110). `held` is what the state holds: an app that isn't there yet can't be stopped.
 * @throws OpsCrewError when the cloud doesn't say, or when the plan puts a stopped app on another
 * compute, which would start it there.
 */
export async function provisionOfStopped(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  input: {
    readonly cloud: ManagedCloudProviderId;
    readonly connector: Pick<ManagedCloudConnector, "appParts">;
    readonly app: ManagedRunningApp;
    readonly held: readonly string[];
    /** The command to run again. */
    readonly again: string;
  },
): Promise<ProvisionStop> {
  const { connector, app, held, again } = input;
  const cloud = managedCloudName(input.cloud) ?? input.cloud;
  const own = COMPUTE_IN_STATE[app.computeKind ?? ""];
  const runsOn =
    own !== undefined && held.includes(own)
      ? app.computeKind
      : Object.entries(COMPUTE_IN_STATE).find(([, address]) => held.includes(address))?.[0];
  const look = async () =>
    runsOn === undefined || connector.appParts === undefined
      ? []
      : await connector.appParts({ ...app, computeKind: runsOn }).catch((error: unknown) => {
          throw new OpsCrewError(
            "PHASE_PRECONDITION",
            deps.redactor.redact(
              `OpsCrew couldn't tell whether the app is stopped on ${cloud}, and an apply could start it then. ${notReadText(error, again)} Nothing was changed.`,
            ),
            { hint: `Fix the cause shown above, then run \`${again}\` again.`, cause: error },
          );
        });
  const parts = await look();
  const { root, environment, app: key } = deps.paths;
  const start = `opscrew start${await commandFlags(root, environment, key)}`;
  const stopped = appStopped(parts);
  if (stopped && runsOn !== app.computeKind) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app is stopped, and the plan moves it from ${runsOn} to ${app.computeKind}, where it would run. Nothing was changed.`,
      { hint: `Run \`${start}\` first, then \`${again}\` again.` },
    );
  }
  const off = parts.filter(({ state }) => state === "off");
  return {
    env: stopped ? { TF_VAR_stopped: "true" } : {},
    texts: stopped
      ? [`The app is stopped, and stays stopped: \`${start}\` starts it.`]
      : off.length === 0 || !cloudFacts(input.cloud).applyStartsStopped
        ? []
        : [
            `Not all of the app is on: ${listText(off.map(partName))} ${off.length === 1 ? "is" : "are"} stopped, and applying this can start ${off.length === 1 ? "it" : "them"}.`,
          ],
    requireKept: ({ saved, summary }) => {
      const { planJson, changes } = summary;
      const started = stopped ? [...new Set(startedBy(changes))] : [];
      if (started.length > 0) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `The app is stopped, and applying this plan would start ${listText(started)}. Nothing was changed.`,
          {
            hint: `Run \`${start}\` first, then \`${again}\` again. After that you can stop the app again.`,
          },
        );
      }
      if (saved === undefined || !knowsStopped(planJson) || leavesStopped(planJson) === stopped) {
        return;
      }
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The app was ${stopped ? "running" : "stopped"} when that plan was made, and it is ${stopped ? "stopped" : "running"} now, so applying it would ${stopped ? "start" : "stop"} the app. Nothing was changed.`,
        { hint: `Run \`${again} --plan-only\` to make a new plan.` },
      );
    },
    requireStill: async () => {
      const now = await look();
      const turned = parts.filter(({ kind, name, state }) => {
        const after = now.find((one) => one.kind === kind && one.name === name)?.state;
        return state === "on" ? after === "off" : state === "off" && after === "on";
      });
      if (turned.length === 0) return;
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `The app was stopped or started while the approval waited (${listText(turned.map(partName))}), and the plan was made before that, so OpsCrew didn't apply it.`,
        { hint: `Run \`${again}\` again once the stop or start is over: it makes a new plan.` },
      );
    },
  };
}
