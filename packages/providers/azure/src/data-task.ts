/**
 * Runs the data task (`hcl/data-task.ts`) on Container Apps: gives the job the run's settings,
 * starts it, waits for it and reads what it printed. The database's login is in the task's own Key
 * Vault, and the job refers to it, only while it runs.
 */
import type {
  ManagedCloudConnectorDeps,
  ManagedCloudDataTaskEnd,
  ManagedCloudDataTaskRun,
} from "@opscrew/contracts";
import { AzureProviderError } from "./connector";
import { DATA_SUBNET } from "./sizes";

/** How often Azure is asked about the job: every 15 seconds, for two hours at most. */
const POLL_MS = 15_000;
const POLLS = 480;
/** The polls in a row without an answer after which the wait ends: the job goes on by itself. */
const SILENT_POLLS = 8;
/** Log Analytics has a line minutes after it was printed: ten for a job that ended well. */
const LOG_POLLS = { well: 40, failed: 20 };
const SECRET = "database-password";
/** The first line of the task's program, which has its settings by then. */
const FIRST = /opscrew-data start /m;
const ENDED = /^(?:Succeeded|Failed|Stopped)$/;
const JOB_ID =
  /^\/subscriptions\/[^/?#]+\/resourceGroups\/([^/?#]+)\/providers\/Microsoft\.App\/jobs\/[^/?#]+$/i;
const VAULT = /^https:\/\/[a-z0-9-]+\.vault\.azure\.net\/?$/i;

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
}
interface ArmAnswer extends Answer {
  readonly headers: Headers;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown) => (isRecord(value) ? value : {});
const records = (value: unknown) => (Array.isArray(value) ? value : []).filter(isRecord);

/** Whether `lines` have the task's last one, and a check's one for each database: logs come late. */
function complete(lines: readonly string[], last: RegExp): boolean {
  const end = lines.find((line) => last.test(line));
  const databases = Number(/ databases=(\d+)/.exec(end ?? "")?.[1] ?? 0);
  return end !== undefined && lines.filter((line) => line.includes(" count ")).length >= databases;
}

/** The connector's `runDataTask`. */
export async function runAzureDataTask(
  tools: {
    readonly arm: (
      method: "GET" | "PATCH" | "POST",
      path: string,
      payload?: unknown,
    ) => Promise<ArmAnswer>;
    /** A call to a service with a token of its own: the Key Vault, Log Analytics. */
    readonly call: (
      scope: string,
      method: "GET" | "PUT" | "PATCH" | "POST",
      url: string,
      payload?: unknown,
    ) => Promise<Answer>;
    readonly finished: (started: ArmAnswer, what: string) => Promise<unknown>;
    readonly refused: (what: string, answer: Answer, group: string) => Error;
    readonly vaultRoleHint: (vault: string) => string;
    readonly apiVersions: { readonly containerApps: string; readonly vault: string };
    readonly deps: Pick<ManagedCloudConnectorDeps, "redactor" | "warn" | "maxPollAttempts">;
    readonly sleep: (ms: number) => Promise<void>;
  },
  input: ManagedCloudDataTaskRun,
): Promise<ManagedCloudDataTaskEnd> {
  const { deps, sleep, refused } = tools;
  const { job, identity, vault, workspace } = recordOf(input.task);
  const group = typeof job === "string" ? JOB_ID.exec(job)?.[1] : undefined;
  if (
    typeof job !== "string" ||
    group === undefined ||
    typeof vault !== "string" ||
    !VAULT.test(vault) ||
    typeof identity !== "string" ||
    typeof workspace !== "string"
  ) {
    throw new AzureProviderError(
      "INVALID_INPUT",
      "The app's infrastructure has no data task yet, which reads and restores its database.",
      {
        hint: `Run \`opscrew provision\`: its plan adds it. Then run this command again. For an app on App Service or on a server, first run \`opscrew design --set network.${DATA_SUBNET.setting}=${DATA_SUBNET.range}\` (in a network of your own, with a free range of it, a /27 or larger): the task needs a Container Apps environment of its own there, and Azure charges about 22 USD a month for one, also while nothing runs.`,
      },
    );
  }
  const variables: Record<string, string> = { ...input.variables, DATA_RUN: input.run };
  if (!/^[A-Za-z0-9-]{1,60}$/.test(input.run) || !/^[a-z]{1,20}$/.test(variables.DATA_JOB ?? "")) {
    throw new AzureProviderError(
      "INVALID_INPUT",
      "A run of the data task has no valid name or job.",
    );
  }
  if (variables.DATA_FILE !== undefined) {
    throw new AzureProviderError(
      "PHASE_PRECONDITION",
      "OpsCrew can't write the database of an app on Azure to a file yet, or fill it from one. Nothing was started.",
      {
        hint: "Checking a restored copy and putting it in the database's place work without a file.",
      },
    );
  }
  deps.redactor.addLiteral(input.password, "database-password");
  const jobUrl = (path = "") => `${job}${path}?api-version=${tools.apiVersions.containerApps}`;
  const vaultName = new URL(vault).hostname.split(".")[0] ?? "";
  const secretUrl = `${vault.replace(/\/$/, "")}/secrets/${SECRET}`;
  const answered = (text: string) => deps.redactor.redact(text).slice(0, 200);

  /** The answer to a call to Azure's API that has to work. */
  async function arm(what: string, ...call: Parameters<typeof tools.arm>): Promise<ArmAnswer> {
    const answer = await tools.arm(...call);
    if (answer.status < 200 || answer.status >= 300) throw refused(what, answer, group ?? "");
    return answer;
  }

  /** The answer of the task's Key Vault to a call that has to work. */
  async function keep(method: "GET" | "PUT" | "PATCH", url: string, payload?: unknown) {
    const answer = await tools.call(
      "https://vault.azure.net/.default",
      method,
      `${url}?api-version=${tools.apiVersions.vault}`,
      payload,
    );
    if (answer.status >= 200 && answer.status < 300) return recordOf(answer.json);
    throw new AzureProviderError(
      "COMMAND_FAILED",
      `The data task's Key Vault ${vaultName} didn't take the change of the database's login (HTTP ${answer.status}): ${answered(answer.text)}`,
      answer.status === 403 ? { hint: tools.vaultRoleHint(vaultName) } : {},
    );
  }

  /** Gives the job what a run needs, or takes it out again. */
  async function settle(login?: string): Promise<void> {
    const what = "the data task's settings";
    const { json } = await arm("Azure didn't show the data task", "GET", jobUrl());
    const { configuration, template } = recordOf(recordOf(json).properties);
    const [container, ...others] = records(recordOf(template).containers);
    const env = Object.entries(variables).map(([name, value]) => ({ name, value }));
    const changed = await arm(`Azure didn't take ${what}`, "PATCH", jobUrl(), {
      properties: {
        configuration: {
          ...recordOf(configuration),
          secrets: login === undefined ? [] : [{ name: SECRET, keyVaultUrl: login, identity }],
        },
        template: {
          ...recordOf(template),
          containers: [
            {
              ...container,
              env:
                login === undefined ? [] : [...env, { name: "DATA_PASSWORD", secretRef: SECRET }],
            },
            ...others,
          ],
        },
      },
    });
    await tools.finished(changed, what);
  }

  /** Turns off every login in the Key Vault, or the one at `id` alone. */
  async function disableLogin(only?: string): Promise<void> {
    const { value } = await keep("GET", `${secretUrl}/versions`);
    for (const { id, attributes } of records(value)) {
      if (typeof id !== "string" || recordOf(attributes).enabled === false) continue;
      if (only !== undefined && id !== only) continue;
      // Only this vault gets the token.
      const version = id.split("/").at(-1) ?? "";
      await keep("PATCH", `${secretUrl}/${encodeURIComponent(version)}`, {
        attributes: { enabled: false },
      });
    }
  }

  const isOwn = ({ properties }: Record<string, unknown>) => {
    const [container] = records(recordOf(recordOf(properties).template).containers);
    const env = records(container?.env);
    return ["DATA_RUN", "DATA_JOB"].every(
      (name) => env.find((one) => one.name === name)?.value === variables[name],
    );
  };
  const executions = async (what: string) =>
    records(recordOf((await arm(what, "GET", jobUrl("/executions"))).json).value);

  /** The run's own execution when it still runs. */
  async function running(): Promise<string | undefined> {
    const found = (await executions("Azure didn't list the runs of the data task")).filter(
      ({ properties }) => !ENDED.test(String(recordOf(properties).status)),
    );
    const own = found.find(isOwn)?.name;
    if (typeof own === "string") return own;
    if (found.length === 0) return undefined;
    throw new AzureProviderError(
      "PROVIDER_ERROR",
      "Another check, restore or copy of this database still runs at Azure, so nothing was started.",
      {
        hint: "Wait until it ends and run this command again. If you started it with another command, that command run again follows it.",
      },
    );
  }

  /** The login of this run alone, when the job turned out to have another command's settings. */
  let theirs: string | undefined;
  /**
   * Stops the execution `name` when it has another command's settings, put into the job between this
   * run's own and its start.
   */
  async function checkOwn(name: string, login: string): Promise<void> {
    for (let poll = 0; poll < SILENT_POLLS; poll++) {
      const its = await executions("Azure didn't show the run of the data task")
        .then((all) => all.find((one) => one.name === name))
        .catch(() => undefined);
      if (its !== undefined) {
        if (isOwn(its)) return;
        theirs = login;
        await arm(
          "Azure didn't stop the data task",
          "POST",
          jobUrl(`/executions/${encodeURIComponent(name)}/stop`),
        );
        throw new AzureProviderError(
          "PROVIDER_ERROR",
          "Another command started the data task at the same moment, and Azure ran its job in the place of this one's. OpsCrew stopped that second run of it, and yours didn't start.",
          { hint: "Wait until the other command ends, then run this command again." },
        );
      }
      await sleep(POLL_MS);
    }
  }

  async function start(): Promise<string> {
    const { id } = await keep("PUT", secretUrl, { value: input.password });
    if (typeof id !== "string" || !id.toLowerCase().startsWith(`${secretUrl.toLowerCase()}/`)) {
      throw new AzureProviderError(
        "PROVIDER_ERROR",
        `The data task's Key Vault ${vaultName} didn't say where it keeps the database's login. Nothing was started.`,
      );
    }
    // The version is part of the address: Azure may still have an earlier login under the name.
    await settle(id);
    const started = await arm("Azure didn't start the data task", "POST", jobUrl("/start"));
    const { name } = recordOf(started.json);
    if (typeof name === "string") {
      await checkOwn(name, id);
      return name;
    }
    for (let poll = 0; poll < SILENT_POLLS; poll++) {
      const found = await running();
      if (found !== undefined) return found;
      await sleep(POLL_MS);
    }
    throw new AzureProviderError(
      "PROVIDER_ERROR",
      "Azure started the data task and doesn't show it yet.",
      { hint: "Run the same command again: it goes on where this one stopped." },
    );
  }

  let forgotten = false;
  /** Turns the login off once the task has it, which its first line shows. */
  async function forgetOnceRead(name: string): Promise<void> {
    if (forgotten) return;
    const lines = await printed(name).catch(() => []);
    if (!lines.some((line) => FIRST.test(line))) return;
    forgotten = await disableLogin().then(
      () => true,
      () => false,
    );
  }

  /** Waits until the execution `name` has ended, and answers how. */
  async function ended(name: string): Promise<string> {
    let silent = 0;
    for (let poll = 0; poll < (deps.maxPollAttempts ?? POLLS); poll++) {
      if (input.stop?.aborted === true) {
        throw new AzureProviderError(
          "COMMAND_FAILED",
          "OpsCrew stopped waiting for the data task.",
        );
      }
      // Two hours outlast a lost connection.
      const its = await executions("Azure didn't show the run of the data task")
        .then((all) => all.find((one) => one.name === name))
        .catch((error: unknown) => {
          if (silent + 1 >= SILENT_POLLS) throw error;
          return undefined;
        });
      silent = its === undefined ? silent + 1 : 0;
      if (silent >= SILENT_POLLS) {
        throw new AzureProviderError(
          "PROVIDER_ERROR",
          "Azure no longer shows the run of the data task, so OpsCrew can't tell how it ended.",
          { hint: "Run the same command again: it goes on where this one stopped." },
        );
      }
      const status = String(recordOf(its?.properties).status);
      if (ENDED.test(status)) return status;
      await forgetOnceRead(name);
      await sleep(POLL_MS);
    }
    throw new AzureProviderError(
      "PROVIDER_ERROR",
      "The data task still runs at Azure, and OpsCrew stopped waiting for it.",
      { hint: "Run the same command again: it goes on waiting for it." },
    );
  }

  async function printed(name: string): Promise<string[]> {
    const answer = await tools.call(
      "https://api.loganalytics.io/.default",
      "POST",
      `https://api.loganalytics.io/v1/workspaces/${encodeURIComponent(String(workspace))}/query`,
      {
        query: `ContainerAppConsoleLogs_CL | where ContainerGroupName_s startswith ${JSON.stringify(name)} | order by _timestamp_d asc | project Log_s`,
      },
    );
    // A workspace no container has written to yet has no such table.
    if (answer.status === 400) return [];
    if (answer.status < 200 || answer.status >= 300) {
      throw refused("Log Analytics didn't show what the data task printed", answer, group ?? "");
    }
    const [table] = records(recordOf(answer.json).tables);
    return (Array.isArray(table?.rows) ? table.rows : []).flatMap((row: unknown) =>
      Array.isArray(row) && typeof row[0] === "string" ? [deps.redactor.redact(row[0])] : [],
    );
  }

  let name = await running();
  if (input.lookOnly === true) return { lines: [] };
  try {
    name ??= await start();
    const status = await ended(name);
    const well = status === "Succeeded";
    const last = well ? / done /m : / failed /m;
    let lines: string[] = [];
    for (let poll = 0; poll < (well ? LOG_POLLS.well : LOG_POLLS.failed); poll++) {
      lines = await printed(name);
      if (complete(lines, last)) break;
      await sleep(POLL_MS);
    }
    if (well) return { lines };
    return { lines, stopped: status === "Stopped" ? "Azure stopped it" : "it failed at Azure" };
  } finally {
    await disableLogin(theirs).catch(() => {
      deps.warn?.(
        `OpsCrew couldn't turn off the password of the app's database in the Key Vault ${vaultName}, where it was for the data task. The next run does it, or disable the versions of its secret ${SECRET} there yourself.`,
      );
    });
    if (theirs === undefined) {
      await settle().catch(() => {
        deps.warn?.(
          `OpsCrew couldn't take the settings of this run out of the data task's job ${job.split("/").at(-1)}. The next run does it.`,
        );
      });
    }
  }
}
