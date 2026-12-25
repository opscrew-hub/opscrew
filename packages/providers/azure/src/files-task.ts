/**
 * Runs the files task (`hcl/files-task.ts`) on Container Apps: starts it with what to do, waits for
 * it and reads the one line it prints at its end.
 */
import type {
  ManagedCloudConnectorDeps,
  ManagedCloudFilesAsk,
  ManagedCloudFilesResult,
} from "@opscrew/contracts";
import { z } from "zod";
import { AzureProviderError } from "./connector";
import { FILES_MARK } from "./files-program";
import { DATA_SUBNET } from "./sizes";

/** How often Azure is asked about the job: every 15 seconds, for two hours at most. */
const POLL_MS = 15_000;
const POLLS = 480;
/** The polls in a row without an answer after which the wait ends: the job goes on by itself. */
const SILENT_POLLS = 8;
/** Where a run whose result didn't reach OpsCrew says how to undo it. */
const IN_THE_LOG =
  "What it did is then in the app's Log Analytics workspace, in the line that starts with opscrew-files, with the moment that undoes it (undo).";
/** Log Analytics has a line minutes after it was printed: ten at most. */
const LOG_POLLS = 40;
const ENDED = /^(?:Succeeded|Failed|Stopped)$/;
const JOB_ID =
  /^\/subscriptions\/[^/?#]+\/resourceGroups\/([^/?#]+)\/providers\/Microsoft\.App\/jobs\/[^/?#]+$/i;

const count = z.number().int().nonnegative();
const CountsSchema = z.object({ change: count, back: count, remove: count });
const ResultSchema = z.object({
  found: CountsSchema,
  same: count,
  unknown: count,
  bytes: count,
  first: z.array(z.object({ name: z.string(), what: CountsSchema.keyof() })),
  done: CountsSchema,
  newer: count,
  failed: count,
  firstFailed: z.array(z.object({ name: z.string(), why: z.string() })),
  through: z.iso.datetime(),
  undo: z.iso.datetime().optional(),
  ended: z.iso.datetime().optional(),
  stopped: z.string().optional(),
});

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
}

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const succeeded = ({ status }: Answer) => status >= 200 && status < 300;

/** The connector's `putFilesBack`. */
export async function runAzureFilesTask(
  tools: {
    readonly arm: (method: "GET" | "POST", path: string, payload?: unknown) => Promise<Answer>;
    /** A call to a service with a token of its own: Log Analytics. */
    readonly call: (
      scope: string,
      method: "POST",
      url: string,
      payload?: unknown,
    ) => Promise<Answer>;
    readonly refused: (what: string, answer: Answer, group: string) => Error;
    readonly apiVersion: string;
    readonly deps: Pick<ManagedCloudConnectorDeps, "redactor" | "maxPollAttempts">;
    readonly sleep: (ms: number) => Promise<void>;
  },
  input: ManagedCloudFilesAsk & { readonly files: unknown },
): Promise<ManagedCloudFilesResult> {
  const { deps, sleep, refused } = tools;
  const { job, workspace } = recordOf(input.files);
  const group = typeof job === "string" ? JOB_ID.exec(job)?.[1] : undefined;
  if (typeof job !== "string" || group === undefined || typeof workspace !== "string") {
    throw new AzureProviderError(
      "PHASE_PRECONDITION",
      "The app's infrastructure has no files task, which puts files back: only the app's own network reaches its storage. Nothing was changed.",
      {
        hint: `On Container Apps, run \`opscrew provision\`: its plan adds the task, which costs only while it runs. On App Service or a server, the task shares the environment of the database's data task: for an app with a database of OpsCrew's, run \`opscrew design --set network.${DATA_SUBNET.setting}=${DATA_SUBNET.range}\` first, which adds about 22 USD a month. Without a database there, copy the old versions yourself, from a machine in the app's network.`,
      },
    );
  }

  /** The answer to a call to Azure's API that has to work. */
  async function arm(what: string, ...call: Parameters<typeof tools.arm>): Promise<unknown> {
    const answer = await tools.arm(...call);
    if (!succeeded(answer)) throw refused(what, answer, group ?? "");
    return answer.json;
  }
  const jobUrl = (path = "") => `${job}${path}?api-version=${tools.apiVersion}`;
  const executions = async () => {
    const json = await arm(
      "Azure didn't list the runs of the files task",
      "GET",
      jobUrl("/executions"),
    );
    return listOf(recordOf(json).value).map((one) => {
      const { name, properties } = recordOf(one);
      return { name, status: String(recordOf(properties).status) };
    });
  };

  if ((await executions()).some(({ status }) => !ENDED.test(status))) {
    throw new AzureProviderError(
      "PROVIDER_ERROR",
      "An earlier run of the files task still goes on at Azure, so nothing was started.",
      {
        hint: "Wait until it ends, then run this command again: it counts what is left to put back.",
      },
    );
  }

  /**
   * The lines that runs of the task printed in the app's log. A workspace that no container has
   * written to yet has no such table: `undefined`.
   */
  async function printed(runs: string, having: string): Promise<string[] | undefined> {
    const url = `https://api.loganalytics.io/v1/workspaces/${encodeURIComponent(String(workspace))}/query`;
    const query = `ContainerAppConsoleLogs_CL | where ContainerGroupName_s startswith ${JSON.stringify(runs)} | where Log_s startswith ${JSON.stringify(FILES_MARK)}${having} | project Log_s`;
    const answer = await tools.call("https://api.loganalytics.io/.default", "POST", url, { query });
    if (answer.status === 400) return undefined;
    if (!succeeded(answer)) {
      throw refused("Log Analytics didn't show what the files task printed", answer, group ?? "");
    }
    return listOf(recordOf(listOf(recordOf(answer.json).tables)[0]).rows).flatMap((row) => {
      const [line] = listOf(row);
      return typeof line === "string" ? [deps.redactor.redact(line.slice(FILES_MARK.length))] : [];
    });
  }
  /**
   * When the run ended whose undo is the moment, from that run's own line: it is there also when the
   * run stopped half-way or OpsCrew stopped waiting for it, on every computer.
   */
  async function endOfUndone(): Promise<string | undefined> {
    const lines = await printed(
      `${job}`.split("/").at(-1) + "-",
      ` | where Log_s contains ${JSON.stringify(`"undo":"${input.moment}"`)}`,
    );
    return lines
      ?.map(parsed)
      .flatMap((one) => (one?.undo === input.moment && one.ended !== undefined ? [one.ended] : []))
      .sort()[0];
  }
  // A run does what its plan said.
  const undoes = input.write ? input.undoes : await endOfUndone();

  const its = recordOf(
    recordOf(await arm("Azure didn't show the files task", "GET", jobUrl())).properties,
  );
  const container = recordOf(listOf(recordOf(its.template).containers)[0]);
  const { cpu, memory } = recordOf(container.resources);
  const settings = {
    FILES_JOB: input.write ? "run" : "count",
    FILES_MOMENT: input.moment,
    ...(input.through === undefined ? {} : { FILES_THROUGH: input.through }),
    FILES_COMPLETE: input.complete ? "yes" : "no",
    ...(undoes === undefined ? {} : { FILES_UNDOES: undoes }),
  };
  // What a start names takes the place of the job's own container, for this run alone.
  const started = await arm("Azure didn't start the files task", "POST", jobUrl("/start"), {
    containers: [
      {
        name: container.name,
        image: container.image,
        command: container.command,
        args: container.args,
        resources: { cpu, memory },
        env: [
          ...listOf(container.env),
          ...Object.entries(settings).map(([name, value]) => ({ name, value })),
        ],
      },
    ],
  });
  let { name } = recordOf(started);
  // An answer without a name: it is the one run that goes on.
  for (let poll = 0; typeof name !== "string" && poll < SILENT_POLLS; poll++) {
    if (poll > 0) await sleep(POLL_MS);
    name = (await executions()).find(({ status }) => !ENDED.test(status))?.name;
  }
  if (typeof name !== "string") {
    throw new AzureProviderError(
      "PROVIDER_ERROR",
      "Azure started the files task and doesn't show it yet.",
      {
        hint: "Wait a few minutes, then run this command again: it counts what is left to put back.",
      },
    );
  }

  let status: string | undefined;
  let silent = 0;
  for (let poll = 0; poll < (deps.maxPollAttempts ?? POLLS); poll++) {
    // Two hours outlast a lost connection.
    const now = await executions().catch((error: unknown) => {
      if (++silent >= SILENT_POLLS) throw error;
      return undefined;
    });
    if (now !== undefined) silent = 0;
    status = now?.find((one) => one.name === name)?.status;
    if (status !== undefined && ENDED.test(status)) break;
    status = undefined;
    await sleep(POLL_MS);
  }
  if (status === undefined) {
    throw new AzureProviderError(
      "PROVIDER_ERROR",
      "The files task still runs at Azure, and OpsCrew stopped waiting for it.",
      {
        hint: `It goes on by itself. Once it ended, run this command again: it counts what is left to put back.${input.write ? ` ${IN_THE_LOG}` : ""}`,
      },
    );
  }

  // A run that failed printed nothing for OpsCrew, or did it well before the end.
  for (let poll = 0; poll < (status === "Succeeded" ? LOG_POLLS : 4); poll++) {
    if (poll > 0) await sleep(POLL_MS);
    const [line] = (await printed(name, "")) ?? [];
    const result = line === undefined ? undefined : parsed(line);
    if (result !== undefined) return { ...result, ...(undoes === undefined ? {} : { undoes }) };
  }
  throw new AzureProviderError(
    "PROVIDER_ERROR",
    `The files task ended at Azure (${status}), and OpsCrew couldn't read what it did.`,
    {
      hint: `${input.write ? "Wait some minutes, then run" : "Run"} this command again: it counts what is left to put back.${input.write ? ` ${IN_THE_LOG}` : ""}`,
    },
  );
}

/** The task's own line, checked. */
function parsed(text: string): ManagedCloudFilesResult | undefined {
  try {
    const { stopped, undo, ended, ...result } = ResultSchema.parse(JSON.parse(text));
    return {
      ...result,
      ...(undo === undefined ? {} : { undo }),
      ...(ended === undefined ? {} : { ended }),
      ...(stopped === undefined ? {} : { stopped }),
    };
  } catch {
    return undefined;
  }
}
