/**
 * Runs the data task (`hcl/data-task.ts`) on Fargate: starts it, waits for it and reads what it
 * printed. The database's login is in Parameter Store only while a task runs.
 */
import type {
  ManagedCloudConnectorDeps,
  ManagedCloudDataTaskEnd,
  ManagedCloudDataTaskRun,
} from "@opscrew/contracts";
import { AwsProviderError } from "./connector";
import { AWS_DATA_CONTAINERS, awsDataLoginName } from "./hcl/data-task";

const ECS = "AmazonEC2ContainerServiceV20141113";
/** How often ECS is asked about the task: every 15 seconds, for two hours at most. */
const POLL_MS = 15_000;
const POLLS = 480;
/** The polls in a row without an answer after which the wait ends: the task goes on by itself. */
const SILENT_POLLS = 8;
/** CloudWatch has a task's last lines a moment after the task ended. */
const LOG_POLL_MS = 5_000;
const LOG_POLLS = 12;
/** Far more than a run prints: a few lines for each database. */
const LOG_PAGES = 20;

type Call = (input: {
  service: string;
  region: string;
  target: string;
  payload: Record<string, unknown>;
  missing: string;
}) => Promise<Record<string, unknown> | undefined>;

interface Placement {
  cluster: string;
  task_definition: string;
  log_group: string;
  security_group: string;
  subnets: string[];
  public_ip: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown) => (Array.isArray(value) ? value : []).filter(isRecord);

/** Whether `lines` have the task's last one, and a check's one for each database: logs come late. */
function complete(lines: readonly string[], last: RegExp): boolean {
  const end = lines.find((line) => last.test(line));
  const databases = Number(/ databases=(\d+)/.exec(end ?? "")?.[1] ?? 0);
  return end !== undefined && lines.filter((line) => line.includes(" count ")).length >= databases;
}

/** The output `data_task`, checked. */
function placement(task: unknown): Placement {
  const its = isRecord(task) ? task : {};
  const texts = ["cluster", "task_definition", "log_group", "security_group"];
  if (
    texts.every((name) => typeof its[name] === "string" && its[name] !== "") &&
    Array.isArray(its.subnets) &&
    its.subnets.length > 0 &&
    its.subnets.every((one) => typeof one === "string") &&
    typeof its.public_ip === "boolean"
  ) {
    return its as unknown as Placement;
  }
  throw new AwsProviderError(
    "INVALID_INPUT",
    "The app's infrastructure has no data task yet, which reads and restores its database.",
    { hint: "Run `opscrew provision`: its plan adds it. Then run this command again." },
  );
}

/** The connector's `runDataTask`. */
export async function runAwsDataTask(
  tools: {
    readonly call: Call;
    readonly deps: Pick<ManagedCloudConnectorDeps, "redactor" | "warn" | "maxPollAttempts">;
    readonly sleep: (ms: number) => Promise<void>;
  },
  input: ManagedCloudDataTaskRun,
): Promise<ManagedCloudDataTaskEnd> {
  const { call, deps, sleep } = tools;
  const { region } = input;
  const at = placement(input.task);
  const job = input.variables.DATA_JOB ?? "";
  if (!/^[A-Za-z0-9-]{1,60}$/.test(input.run) || !/^[a-z]{1,20}$/.test(job)) {
    throw new AwsProviderError("INVALID_INPUT", "A run of the data task has no valid name or job.");
  }
  deps.redactor.addLiteral(input.password, "database-password");
  for (const part of input.password.split("\n")) {
    if (part !== "") deps.redactor.addLiteral(part, "database-password");
  }
  const startedBy = `opscrew-${job}/${input.run}`;
  const login = awsDataLoginName(input.appName, input.environment);
  const api = async (service: string, target: string, payload: Record<string, unknown>) =>
    (await call({ service, region, target, payload, missing: "ResourceNotFoundException" })) ?? {};
  const describe = async (tasks: readonly string[]) =>
    tasks.length === 0
      ? []
      : records((await api("ecs", `${ECS}.DescribeTasks`, { cluster: at.cluster, tasks })).tasks);

  /** The run's own task when it still runs. The cluster has no other tasks than these. */
  async function running(): Promise<string | undefined> {
    const { taskArns } = await api("ecs", `${ECS}.ListTasks`, { cluster: at.cluster });
    const arns = (Array.isArray(taskArns) ? taskArns : []).filter(
      (one): one is string => typeof one === "string",
    );
    const found = (await describe(arns)).filter(({ lastStatus }) => lastStatus !== "STOPPED");
    const own = found.find((one) => one.startedBy === startedBy)?.taskArn;
    if (typeof own === "string") return own;
    if (found.length === 0) return undefined;
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      "Another check, restore or copy of this database still runs at AWS, so nothing was started.",
      {
        hint: "Wait until it ends and run this command again. If you started it with another command, that command run again follows it.",
      },
    );
  }

  async function start(): Promise<string> {
    await api("ssm", "AmazonSSM.PutParameter", {
      Name: login,
      Value: input.password,
      Type: "SecureString",
      Overwrite: true,
    });
    const environment = Object.entries({ ...input.variables, DATA_RUN: input.run }).map(
      ([name, value]) => ({ name, value }),
    );
    const { tasks, failures } = await api("ecs", `${ECS}.RunTask`, {
      cluster: at.cluster,
      taskDefinition: at.task_definition,
      launchType: "FARGATE",
      count: 1,
      startedBy,
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: at.subnets,
          securityGroups: [at.security_group],
          assignPublicIp: at.public_ip ? "ENABLED" : "DISABLED",
        },
      },
      overrides: {
        containerOverrides: AWS_DATA_CONTAINERS.map((name) => ({ name, environment })),
      },
    });
    const arn = records(tasks)[0]?.taskArn;
    if (typeof arn === "string") return arn;
    const why = records(failures)
      .flatMap(({ reason, detail }) => [reason, detail].filter((one) => typeof one === "string"))
      .join(": ");
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `AWS didn't start the data task${why === "" ? "" : ` (${deps.redactor.redact(why).slice(0, 200)})`}. Nothing was changed.`,
      { hint: "Run this command again in a few minutes." },
    );
  }

  let forgotten = false;
  /** Whether the login is gone from Parameter Store. */
  async function forgetLogin(): Promise<boolean> {
    forgotten ||= await call({
      service: "ssm",
      region,
      target: "AmazonSSM.DeleteParameter",
      payload: { Name: login },
      missing: "ParameterNotFound",
    }).then(
      () => true,
      () => false,
    );
    return forgotten;
  }

  /** Waits until the task `arn` has stopped, and deletes the login once its container has it. */
  async function stopped(arn: string): Promise<Record<string, unknown>> {
    let silent = 0;
    for (let poll = 0; poll < (deps.maxPollAttempts ?? POLLS); poll++) {
      if (input.stop?.aborted === true) {
        throw new AwsProviderError("COMMAND_FAILED", "OpsCrew stopped waiting for the data task.");
      }
      // Two hours outlast a lost connection, and a new task isn't always found at once.
      const [task] = await describe([arn]).catch((error: unknown) => {
        if (silent + 1 >= SILENT_POLLS) throw error;
        return [];
      });
      silent = task === undefined ? silent + 1 : 0;
      if (task?.lastStatus === "STOPPED") return task;
      const data = records(task?.containers).find(({ name }) => name === "data");
      if (!forgotten && /^(?:RUNNING|STOPPED)$/.test(String(data?.lastStatus))) await forgetLogin();
      if (silent >= SILENT_POLLS) break;
      await sleep(POLL_MS);
    }
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      "The data task still runs at AWS, and OpsCrew stopped waiting for it.",
      { hint: "Run the same command again: it goes on waiting for it." },
    );
  }

  async function printed(id: string): Promise<string[]> {
    const lines: string[] = [];
    for (const name of AWS_DATA_CONTAINERS) {
      let nextToken: string | undefined;
      for (let page = 0; page < LOG_PAGES; page++) {
        const data = await api("logs", "Logs_20140328.GetLogEvents", {
          logGroupName: at.log_group,
          logStreamName: `${name}/${name}/${id}`,
          startFromHead: true,
          ...(nextToken === undefined ? {} : { nextToken }),
        });
        for (const { message } of records(data.events)) {
          if (typeof message === "string") lines.push(deps.redactor.redact(message));
        }
        const next = data.nextForwardToken;
        if (typeof next !== "string" || next === nextToken) break;
        nextToken = next;
      }
    }
    return lines;
  }

  let arn = await running();
  if (input.lookOnly === true) return { lines: [] };
  try {
    arn ??= await start();
    const task = await stopped(arn);
    const containers = records(task.containers);
    const well = containers.length > 0 && containers.every(({ exitCode }) => exitCode === 0);
    // Without an exit code nothing ran, so there is nothing to read.
    const ran = containers.some(({ exitCode }) => typeof exitCode === "number");
    const last = well ? / done /m : / failed /m;
    let lines: string[] = [];
    for (let poll = 0; ran && poll < LOG_POLLS; poll++) {
      lines = await printed(arn.split("/").at(-1) ?? "");
      if (complete(lines, last)) break;
      await sleep(LOG_POLL_MS);
    }
    if (well) return { lines };
    const why = [task.stoppedReason, ...containers.map(({ reason }) => reason)];
    const texts = [...new Set(why.filter((one) => typeof one === "string" && one !== ""))];
    const text = deps.redactor.redact(texts.join("; ")).slice(0, 300);
    return { lines, stopped: text === "" ? "AWS stopped it" : text };
  } finally {
    if (!(await forgetLogin())) {
      deps.warn?.(
        `OpsCrew couldn't delete ${login} from AWS's Parameter Store, which has the password of the app's database for the data task. The next run deletes it, or delete it there yourself.`,
      );
    }
  }
}
