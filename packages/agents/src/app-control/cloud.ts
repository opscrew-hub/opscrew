/**
 * `opscrew start`, `opscrew stop` and `opscrew restart` on AWS, Azure and Google Cloud (feature 110,
 * T11005): the app's web process, its workers and its scheduled jobs together, each by its cloud's
 * own way to stop it. Nothing of the infrastructure changes and the data isn't touched. No mark says
 * that the app was stopped: the cloud does, when nothing of the app is on.
 */
import type {
  ApprovalRequest,
  IacEngine,
  ManagedAppPart,
  ManagedStoppedApp,
} from "@opscrew/contracts";
import { listText, OpsCrewError, realSleep } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { awsApp, runAwsVerify } from "../aws/operations";
import { azureApp, runAzureVerify } from "../azure/operations";
import type { PhaseDeps } from "../context";
import { gcpApp, runGcpVerify } from "../gcp/operations";
import { NOTHING_CHANGED } from "../promote/shared";
import { appStopped, partName } from "../shared/cloud-parts";
import {
  accountText,
  type ManagedAppAt,
  managedCloudName,
  requireManagedAccount,
  requireSameAccount,
} from "../shared/managed-cloud";
import { requireOwnPlace } from "../shared/managed-place";
import { olderPackage, restoredDatabase } from "../snapshot/cloud";
import { requireNoUnfinishedRestore } from "../snapshot/cloud-restore-record";
import { requireNoDeployOrMove, type SnapshotRun } from "../snapshot/run";
import {
  type AppControlVerb,
  appControlHash,
  hashListed,
  type PlannedContainer,
  verbTitle,
} from "./plan";
import type { ControlAppOptions, ControlAppResult } from "./run";
import { makeAppControlRunId } from "./servers";

/** How long the app has to answer after a start. */
const ANSWER_MS = 5 * 60_000;
const POLL_MS = 10_000;

const PAST = { stop: "Stopped", start: "Started", restart: "Restarted" } as const;

/** The app at its cloud, whichever it is. */
export function cloudAppAt(
  deps: PhaseDeps,
  plan: DeployPlan,
  engine?: IacEngine,
): Promise<ManagedAppAt> {
  const { provider } = plan.target;
  return provider === "aws"
    ? awsApp(deps, { plan })
    : provider === "azure"
      ? azureApp(deps, { plan })
      : gcpApp(deps, { plan, ...(engine === undefined ? {} : { engine }) });
}

/** How many copies of the web process the plan has, where the cloud counts them (AWS's ECS). */
function webCopies({ target }: DeployPlan): number {
  const { desiredCount, minCopies } =
    target.provider === "aws" ? (target.components.compute?.config ?? {}) : {};
  if (typeof desiredCount === "number") return desiredCount;
  if (typeof minCopies === "number") return minCopies;
  // As many as its instances, which are two unless the plan says otherwise.
  return target.provider === "aws" && target.compute === "ecs-ec2" ? 2 : 1;
}

/** `parts` as a start gives them back: as many copies as the plan has, each job's times on. */
function asPlanned(plan: DeployPlan, parts: readonly ManagedAppPart[]): ManagedStoppedApp {
  const names = (kind: ManagedAppPart["kind"]) =>
    parts.filter((part) => part.kind === kind).map(({ name }) => name);
  const [workers, jobs] = [names("worker"), names("job")];
  const count = (worker: string) =>
    plan.processes.workers.find(({ name }) => name === worker)?.count ?? 1;
  return {
    ...(names("web").length === 0 ? {} : { web: { copies: webCopies(plan) } }),
    ...(workers.length === 0
      ? {}
      : { workers: Object.fromEntries(workers.map((name) => [name, { copies: count(name) }])) }),
    ...(jobs.length === 0 ? {} : { jobs: Object.fromEntries(jobs.map((name) => [name, {}])) }),
  };
}

/** What stays as it is, and still costs something, while the app is stopped on this compute. */
function leftText({ target }: DeployPlan): string {
  const compute = "compute" in target ? target.compute : undefined;
  const costs: Record<string, string> = {
    "ecs-ec2": "The cluster's EC2 instances keep running and cost the same.",
    "app-service": "The App Service plan costs the same while the app is stopped.",
    "lightsail-containers": "Lightsail bills a disabled service all the same.",
    "vm-compose": "The server's disk and address still cost something; its processors don't.",
    "compute-engine": "The server's disk and address still cost something; its processors don't.",
  };
  const own = costs[compute ?? ""];
  return `The data, the settings and the app's address stay as they are.${own === undefined ? "" : ` ${own}`} A database, a cache or a load balancer that the cloud runs for the app goes on and costs the same.`;
}

const TELLS: Record<AppControlVerb, string> = {
  stop: "Stops all of the app: first the scheduled jobs' times, with any run that is under way, then the web process and the workers.",
  start:
    "Starts all of the app as the plan has it, in the version that was deployed last: the workers and the web process, then the scheduled jobs' times.",
  restart:
    "Stops all of the app and starts it again as the plan has it, in the version that was deployed last (it applies no change; deploy for that). The app doesn't answer in between.",
};

/** The approval of `verb`, bound to `planHash`; `isAppControlRequest` knows it. */
function cloudRequest(input: {
  readonly run: SnapshotRun;
  readonly verb: AppControlVerb;
  readonly parts: readonly ManagedAppPart[];
  readonly account: string;
  readonly planHash: string;
}): ApprovalRequest {
  const { run, verb, parts, account, planHash } = input;
  const { plan, environment } = run;
  const cloud = managedCloudName(plan.target.provider);
  const server = "compute" in plan.target && /-compose$|-engine$/.test(plan.target.compute);
  const lines = [
    server ? `${verbTitle(verb)}s the app's server, with everything that runs on it.` : TELLS[verb],
    leftText(plan),
    `On ${cloud}, in ${account}:`,
    ...parts.map(
      (part) =>
        `  - ${partName(part)}: ${part.state}${part.left === undefined ? "" : `, but ${part.left}`}`,
    ),
    ...(run.unseenDeploy === undefined ? [] : [run.unseenDeploy]),
    `- Parts: ${parts.length} on ${cloud}. This approval works once: a deploy, start, stop or restart changes them and invalidates this hash.`,
    `Plan hash: ${planHash}`,
  ];
  return {
    kind: "remote-exec",
    title: `${verbTitle(verb)} the app ${plan.app.name} in ${environment}`,
    details: run.deps.redactor.redact(lines.join("\n")),
    planHash,
    ...(verb === "stop" ? { confirmPhrase: plan.app.name } : {}),
  };
}

/** Waits until the app runs and answers. `wrong`: what still is after the last look. `asked`: whether it has an address to ask. */
async function answers(
  run: SnapshotRun,
  engine: IacEngine | undefined,
  wait: { now: () => number; sleep: (ms: number) => Promise<void> },
): Promise<{ readonly wrong?: string; readonly asked: boolean }> {
  const { deps, plan } = run;
  const options = { plan, ...(engine === undefined ? {} : { engine }) };
  const { provider } = plan.target;
  const look = () =>
    provider === "aws"
      ? runAwsVerify(deps, options)
      : provider === "azure"
        ? runAzureVerify(deps, options)
        : runGcpVerify(deps, options);
  const end = wait.now() + ANSWER_MS;
  for (;;) {
    let wrong: string;
    try {
      const { checks } = await look();
      // An alarm goes off by the stop itself, and ends minutes later.
      const bad = checks.filter(({ id, ok }) => !ok && !id.endsWith("-alarms"));
      if (bad.length === 0) return { asked: checks.some(({ id }) => id.endsWith("-endpoint")) };
      wrong = bad.map(({ detail }) => detail).join("; ");
    } catch (error) {
      wrong = error instanceof Error ? error.message : String(error);
    }
    if (wait.now() >= end) {
      return { wrong: deps.redactor.redact(wrong).replace(/[.\s]+$/, ""), asked: true };
    }
    await wait.sleep(POLL_MS);
  }
}

/** Starts, stops or restarts the whole app on a managed cloud, once its plan's hash is approved. */
export async function controlCloudApp(
  run: SnapshotRun,
  options: ControlAppOptions,
): Promise<ControlAppResult> {
  const { deps, plan, environment, flags } = run;
  const { verb } = options;
  const services = options.services ?? {};
  const cloud = managedCloudName(plan.target.provider) ?? plan.target.provider;
  const command = `opscrew ${verb}${flags}`;
  if (options.service !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `On ${cloud}, OpsCrew starts and stops the whole app: its web process, workers and scheduled jobs together, so --service is not available there. ${NOTHING_CHANGED}`,
      { hint: `Run \`${command}\` without --service.` },
    );
  }
  const engine = await services.engine?.(plan.infra.engine);
  await requireOwnPlace(deps, plan, {
    command: verb,
    ...(engine === undefined ? {} : { engine }),
  });
  const { plugin, connector, app } = await cloudAppAt(deps, plan, engine);
  const { appParts, startApp, stopApp } = connector;
  if (appParts === undefined || startApp === undefined || stopApp === undefined) {
    throw olderPackage(plan, `${verb} an app`);
  }
  const account = await requireManagedAccount(deps, plugin, connector);
  if (verb !== "stop") {
    await requireNoUnfinishedRestore(
      deps,
      plan,
      `${verb} the app`,
      restoredDatabase(deps, plan, services.engine),
    );
  }

  /** What is there, and the hash that an approval of `verb` is bound to. */
  const read = async () => {
    const all = await appParts(app);
    const containers: PlannedContainer[] = all.map(({ kind, name, state, detail }) => ({
      id: `${kind}:${name}`,
      service: name,
      state,
      startedAt: "",
      image: detail,
    }));
    const planHash = appControlHash({
      verb,
      app: plan.app.name,
      environment,
      target: { provider: plan.target.provider, account },
      servers: [{ name: app.region, containers }],
    });
    return { all, parts: all.filter(({ state }) => state !== "missing"), planHash };
  };
  const { all, parts, planHash } = await read();
  if (!parts.some(({ kind }) => kind === "web")) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${cloud} has no ${plan.app.name} for ${environment} in ${accountText(plugin, account)}, region ${app.region}. ${NOTHING_CHANGED}`,
      {
        hint: `If it was never deployed, run \`opscrew provision${flags}\` first. If it was, sign in to the account it is in.`,
      },
    );
  }
  const changedSince = () =>
    new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The app changed since that plan was made (a deploy, a start, a stop or a restart), so ${NOTHING_CHANGED.toLowerCase()}`,
      { hint: `Run \`${command} --plan-only\` to make a new plan.` },
    );
  const { approved = [] } = options;
  if (approved.length > 0 && !hashListed(approved, planHash)) throw changedSince();
  const missing = all.filter(({ state }) => state === "missing");
  if (missing.length > 0 && verb !== "stop") {
    deps.reporter.warn(
      `${cloud} doesn't have ${listText(missing.map(partName))} yet, so this doesn't start ${missing.length === 1 ? "it" : "them"}: \`opscrew provision${flags}\` makes what the plan has, and the next deploy starts it.`,
    );
  }

  const off = parts.filter(({ state }) => state === "off");
  // A stop that was cut off can leave a run under way though everything is off: this ends it. The
  // hash doesn't have it, as such a run may also end by itself while the approval waits.
  const left = parts.some((part) => part.left !== undefined);
  if (verb === "stop" ? appStopped(all) && !left : verb === "start" && off.length === 0) {
    const summary = `The app ${plan.app.name} in ${environment} is already ${verb === "stop" ? "stopped" : "running"} on ${cloud}.`;
    deps.reporter.info(summary);
    return { verb, changed: false, nothingToDo: true, summary, servers: [], checked: false };
  }

  const runId = makeAppControlRunId(deps.env, services.randomHex);
  const audit = (action: string, decision: "ask" | "approved" | "deny") =>
    deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action,
      target: `${plan.app.name} on ${cloud}`,
      decision,
      detail: `env ${environment}; plan ${planHash}; run ${runId}`,
    });
  await audit(`plan app ${verb}`, "ask");
  const approval = await deps.approvals.request(
    cloudRequest({ run, verb, parts, account: accountText(plugin, account), planHash }),
  );
  if (!approval.approved) {
    await audit(`${verb} app refused`, "deny");
    const confirmFlag = verb === "stop" ? ` --confirm ${plan.app.name}` : "";
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The app was not ${PAST[verb].toLowerCase()}${approval.reason === undefined ? "" : `: ${approval.reason}`}. ${NOTHING_CHANGED}`,
      {
        hint: `Run \`${command}\` again and approve it, or pass --approve ${planHash}${confirmFlag} in a script (it works once).`,
      },
    );
  }
  await deps.approvals.assertApprovedRemoteExec(planHash);
  await requireNoDeployOrMove(run, `${verb} the app`);
  await requireSameAccount(deps, plugin, connector, account);
  if ((await read()).planHash !== planHash) throw changedSince();

  /** What to say of a step that fails: some of the app may have changed by then. */
  const half = (error: unknown): never => {
    deps.reporter.warn(
      `Some of the app may have changed already. Run \`${command}\` again, which goes on with the rest, or \`opscrew status${flags}\`, which shows how it is.`,
    );
    throw error;
  };
  if (verb !== "start" && (left || parts.some(({ state }) => state === "on"))) {
    deps.reporter.step(`Stopping the app on ${cloud}: this can take minutes`);
    // What ran isn't kept: a start goes by the plan.
    await stopApp({ ...app, note: async () => undefined }).catch(half);
    await audit("stop app", "approved");
  }
  const subject = `the app ${plan.app.name} in ${environment}`;
  const done = (summary: string, checked: boolean): ControlAppResult => {
    deps.reporter.success(summary);
    return { verb, changed: true, nothingToDo: false, summary, planHash, servers: [], checked };
  };
  if (verb === "stop") return done(`Stopped ${subject}.`, false);

  deps.reporter.step(`Starting the app on ${cloud}`);
  const stopped = asPlanned(plan, verb === "start" ? off : parts);
  await startApp({ ...app, stopped }).catch(half);
  await audit("start app", "approved");
  deps.reporter.step("Checking that the app answers (up to 5 minutes)");
  const { wrong, asked } = await answers(run, engine, {
    now: services.now ?? Date.now,
    sleep: services.sleep ?? realSleep,
  });
  if (wrong !== undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${PAST[verb]} ${subject}, but the app did not answer: ${wrong}.`,
      { hint: `Run \`opscrew logs${flags}\` to see why the app did not answer.` },
    );
  }
  return asked
    ? done(`${PAST[verb]} ${subject}, and the app answers.`, true)
    : done(
        `${PAST[verb]} ${subject}. ${cloud} says that it runs. OpsCrew knows no address of it, so open the app to see that it answers.`,
        false,
      );
}
