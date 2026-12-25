/**
 * Runs the data task (`hcl/data-task.ts`) on Cloud Run: starts the job, waits for it and reads what
 * it printed. The database's login is in Secret Manager only while the job runs.
 */
import type {
  ManagedCloudConnectorDeps,
  ManagedCloudDataTaskEnd,
  ManagedCloudDataTaskRun,
} from "@opscrew/contracts";
import { GcpProviderError } from "./connector";

/** How often Cloud Run is asked about the job: every 15 seconds, for two hours at most. */
const POLL_MS = 15_000;
const POLLS = 480;
/** The polls in a row without an answer after which the wait ends: the job goes on by itself. */
const SILENT_POLLS = 8;
/** Cloud Logging has a job's last lines a moment after the job ended. */
const LOG_POLL_MS = 5_000;
const LOG_POLLS = 12;
/** Far more than a run prints: a few lines for each database. */
const PAGES = 20;

const LOGIN = "DATA_PASSWORD";
/** The first line of the task's program, which has its settings by then. */
const FIRST = /opscrew-data start /m;

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
}

type Env = { readonly name: string; readonly value?: string; readonly valueSource?: unknown };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown) => (Array.isArray(value) ? value : []).filter(isRecord);
const within = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((at, name) => (isRecord(at) ? at[name] : undefined), value);

/** Whether `lines` have the task's last one, and a check's one for each database: logs come late. */
function complete(lines: readonly string[], last: RegExp): boolean {
  const end = lines.find((line) => last.test(line));
  const databases = Number(/ databases=(\d+)/.exec(end ?? "")?.[1] ?? 0);
  return end !== undefined && lines.filter((line) => line.includes(" count ")).length >= databases;
}

/** The connector's `runDataTask`. */
export async function runGcpDataTask(
  tools: {
    readonly fetch: (
      method: "GET" | "POST" | "PATCH",
      url: string,
      payload?: unknown,
    ) => Promise<Answer>;
    readonly refused: (what: string, answer: Answer, permission?: string) => Error;
    readonly secretUrl: (id: string) => string;
    readonly deps: Pick<ManagedCloudConnectorDeps, "redactor" | "warn" | "maxPollAttempts">;
    readonly sleep: (ms: number) => Promise<void>;
  },
  input: ManagedCloudDataTaskRun,
): Promise<ManagedCloudDataTaskEnd> {
  const { deps, sleep, refused } = tools;
  const [job, secret] = [within(input.task, "job"), within(input.task, "secret")];
  if (typeof job !== "string" || job === "" || typeof secret !== "string" || secret === "") {
    throw new GcpProviderError(
      "INVALID_INPUT",
      "The app's infrastructure has no data task yet, which reads and restores its database.",
      { hint: "Run `opscrew provision`: its plan adds it. Then run this command again." },
    );
  }
  const variables: Record<string, string> = { ...input.variables, DATA_RUN: input.run };
  if (!/^[A-Za-z0-9-]{1,60}$/.test(input.run) || !/^[a-z]{1,20}$/.test(variables.DATA_JOB ?? "")) {
    throw new GcpProviderError("INVALID_INPUT", "A run of the data task has no valid name or job.");
  }
  deps.redactor.addLiteral(input.password, "database-password");
  const run = "https://run.googleapis.com/v2";
  const jobUrl = `${run}/projects/{projectId}/locations/${encodeURIComponent(input.region)}/jobs/${encodeURIComponent(job)}`;
  const secretUrl = tools.secretUrl(secret);

  /** The answer to a call that has to work. */
  async function ask(
    what: string,
    permission: string,
    ...call: Parameters<typeof tools.fetch>
  ): Promise<Record<string, unknown>> {
    const answer = await tools.fetch(...call);
    if (answer.status < 200 || answer.status >= 300) throw refused(what, answer, permission);
    return isRecord(answer.json) ? answer.json : {};
  }

  const execution = (name: string) =>
    ask("Cloud Run didn't show the data task", "run.executions.get", "GET", `${run}/${name}`);

  /** The run's own execution when it still runs. */
  async function running(): Promise<string | undefined> {
    const listed = await ask(
      "Cloud Run didn't list the runs of the data task",
      "run.executions.list",
      "GET",
      `${jobUrl}/executions?pageSize=20`,
    );
    const found = records(listed.executions).filter(({ completionTime }) => !completionTime);
    const has = (one: Record<string, unknown>, name: string) =>
      records(within(records(within(one, "template", "containers"))[0], "env")).find(
        (variable) => variable.name === name,
      )?.value;
    const own = found.find((one) =>
      ["DATA_RUN", "DATA_JOB"].every((name) => has(one, name) === variables[name]),
    )?.name;
    if (typeof own === "string") return own;
    if (found.length === 0) return undefined;
    throw new GcpProviderError(
      "PROVIDER_ERROR",
      "Another check, restore or copy of this database still runs at Google Cloud, so nothing was started.",
      {
        hint: "Wait until it ends and run this command again. If you started it with another command, that command run again follows it.",
      },
    );
  }

  /** Leaves the secret without a login. */
  async function destroyLogin(): Promise<void> {
    const { versions } = await ask(
      "Secret Manager didn't list the versions of the data task's login",
      "secretmanager.versions.list",
      "GET",
      `${secretUrl}/versions?filter=${encodeURIComponent("state:ENABLED")}`,
    );
    for (const { name } of records(versions)) {
      if (typeof name !== "string") continue;
      await ask(
        "Secret Manager didn't destroy the data task's login",
        "secretmanager.versions.destroy",
        "POST",
        `https://secretmanager.googleapis.com/v1/${name}:destroy`,
        {},
      );
    }
  }

  /**
   * Makes the job read the login by its version's number, or not at all: Google doesn't promise that
   * `latest` is the newest at once, and takes no job that names a secret without a value.
   */
  async function nameLogin(version?: string): Promise<void> {
    const its = await ask("Cloud Run didn't show the data task", "run.jobs.get", "GET", jobUrl);
    const template = within(its, "template", "template");
    const [container, ...others] = records(within(template, "containers"));
    const has = records(container?.env) as unknown as Env[];
    const env = has.filter(({ name }) => name !== LOGIN);
    if (version === undefined && env.length === has.length) return;
    if (version !== undefined) {
      env.push({ name: LOGIN, valueSource: { secretKeyRef: { secret, version } } });
    }
    let change = await ask(
      "Cloud Run didn't take the reference to the data task's login",
      "run.jobs.update",
      "PATCH",
      jobUrl,
      {
        ...its,
        template: {
          ...(its.template as object),
          template: {
            ...(template as object),
            containers: [{ ...container, env }, ...others],
          },
        },
      },
    );
    for (let poll = 0; change.done !== true && poll < LOG_POLLS * 2; poll++) {
      await sleep(LOG_POLL_MS);
      change = await ask(
        "Cloud Run didn't say whether it changed the data task",
        "run.operations.get",
        "GET",
        `${run}/${String(change.name)}`,
      );
    }
    const failed = within(change, "error", "message");
    if (change.done === true && failed === undefined) return;
    throw new GcpProviderError(
      "PROVIDER_ERROR",
      `Cloud Run didn't take the reference to the data task's login${typeof failed === "string" ? `: ${deps.redactor.redact(failed).slice(0, 200)}` : " in time"}. Nothing was changed in the database.`,
      { hint: "Run this command again in a few minutes." },
    );
  }

  async function start(): Promise<string> {
    const { name: version } = await ask(
      "Secret Manager didn't take the database's login for the data task",
      "secretmanager.versions.add",
      "POST",
      `${secretUrl}:addVersion`,
      { payload: { data: Buffer.from(input.password, "utf8").toString("base64") } },
    );
    await nameLogin(String(version).split("/").at(-1) ?? "");
    const started = await ask(
      "Cloud Run didn't start the data task",
      "run.jobs.runWithOverrides",
      "POST",
      `${jobUrl}:run`,
      {
        overrides: {
          taskCount: 1,
          containerOverrides: [
            { env: Object.entries(variables).map(([name, value]) => ({ name, value })) },
          ],
        },
      },
    );
    const name = within(started, "metadata", "name");
    if (typeof name === "string" && name.includes("/executions/")) return name;
    const found = await running();
    if (found !== undefined) return found;
    throw new GcpProviderError(
      "PROVIDER_ERROR",
      "Cloud Run started the data task and doesn't show it yet.",
      { hint: "Run the same command again: it goes on where this one stopped." },
    );
  }

  let forgotten = false;
  /**
   * Destroys the login once the task has it, which its first line shows. The job's reference to it goes
   * first: Google refuses any change of a job that names a version that is gone, a provision's too.
   */
  async function forgetOnceRead(name: string): Promise<void> {
    if (forgotten) return;
    const lines = await printed(name).catch(() => []);
    if (!lines.some((line) => FIRST.test(line))) return;
    const unnamed = await nameLogin().then(
      () => true,
      () => false,
    );
    forgotten = await destroyLogin().then(
      () => unnamed,
      () => false,
    );
  }

  /** Waits until the execution `name` has ended. */
  async function ended(name: string): Promise<Record<string, unknown>> {
    let silent = 0;
    for (let poll = 0; poll < (deps.maxPollAttempts ?? POLLS); poll++) {
      if (input.stop?.aborted === true) {
        throw new GcpProviderError("COMMAND_FAILED", "OpsCrew stopped waiting for the data task.");
      }
      // Two hours outlast a lost connection.
      const its = await execution(name).catch((error: unknown) => {
        if (++silent >= SILENT_POLLS) throw error;
        return undefined;
      });
      if (its !== undefined) silent = 0;
      if (its?.completionTime) return its;
      await forgetOnceRead(name);
      await sleep(POLL_MS);
    }
    throw new GcpProviderError(
      "PROVIDER_ERROR",
      "The data task still runs at Google Cloud, and OpsCrew stopped waiting for it.",
      { hint: "Run the same command again: it goes on waiting for it." },
    );
  }

  async function printed(name: string): Promise<string[]> {
    const lines: string[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < PAGES; page++) {
      const data = await ask(
        "Cloud Logging didn't show what the data task printed",
        "logging.logEntries.list",
        "POST",
        "https://logging.googleapis.com/v2/entries:list",
        {
          resourceNames: [name.split("/").slice(0, 2).join("/")],
          filter: `resource.type="cloud_run_job" AND resource.labels.job_name=${JSON.stringify(job)} AND labels."run.googleapis.com/execution_name"=${JSON.stringify(name.split("/").at(-1))}`,
          orderBy: "timestamp asc",
          pageSize: 1000,
          ...(pageToken === undefined ? {} : { pageToken }),
        },
      );
      for (const { textPayload } of records(data.entries)) {
        if (typeof textPayload === "string") lines.push(deps.redactor.redact(textPayload));
      }
      const next = data.nextPageToken;
      if (typeof next !== "string" || next === "") break;
      pageToken = next;
    }
    return lines;
  }

  let name = await running();
  if (input.lookOnly === true) return { lines: [] };
  try {
    name ??= await start();
    const its = await ended(name);
    const well = Number(its.succeededCount ?? 0) > 0;
    const last = well ? / done /m : / failed /m;
    const why = records(its.conditions)
      .filter(({ state }) => state === "CONDITION_FAILED")
      .map(({ message }) => message)
      .find((one): one is string => typeof one === "string" && one !== "");
    // A job that never ran printed nothing, and one that was killed no last line.
    const polls = well || /exit code/.test(why ?? "") ? LOG_POLLS : 1;
    let lines: string[] = [];
    for (let poll = 0; poll < polls; poll++) {
      lines = await printed(name);
      if (complete(lines, last)) break;
      await sleep(LOG_POLL_MS);
    }
    if (well) return { lines };
    const text = deps.redactor.redact(why ?? "").slice(0, 300);
    return { lines, stopped: text === "" ? "Google Cloud stopped it" : text };
  } finally {
    await nameLogin().catch(() => {
      deps.warn?.(
        `OpsCrew couldn't take the reference to the database's login out of the Cloud Run job ${job}. The login itself doesn't depend on it. The next run does it, and until then a provision that changes the job may be refused.`,
      );
    });
    await destroyLogin().catch(() => {
      deps.warn?.(
        `OpsCrew couldn't take the password of the app's database out of the secret ${secret} in Secret Manager, where it was for the data task. The next run does it, or destroy the secret's versions there yourself.`,
      );
    });
  }
}
