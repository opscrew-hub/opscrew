/**
 * Runs the data task (`hcl/data-task.ts`) on Container Apps: gives the job the run's settings,
 * starts it, waits for it and reads what it printed. The database's login is in the task's own Key
 * Vault, and the job refers to it, only while it runs. A load of a file has a container before the
 * database's, which brings the file from the app's container registry (`dump-program.ts`); a dump to
 * a file has one after it, which sends the file there (`store-program.ts`).
 */
import { randomBytes } from "node:crypto";
import type {
  ManagedCloudConnectorDeps,
  ManagedCloudDataTaskEnd,
  ManagedCloudDataTaskRun,
} from "@opscrew/contracts";
import { AzureProviderError } from "./connector";
import { DUMP_PROGRAM } from "./dump-program";
import { DUMP_REPOSITORY, DUMP_SECRET, dumpPlace } from "./dump-upload";
import { DATA_SUBNET } from "./sizes";
import { STORE_PROGRAM } from "./store-program";
import { isVault, type TaskVaultTools, taskSecret } from "./task-vault";

/** How often Azure is asked about the job: every 15 seconds, for two hours at most. */
const POLL_MS = 15_000;
const POLLS = 480;
/** The polls in a row without an answer after which the wait ends: the job goes on by itself. */
const SILENT_POLLS = 8;
/** Log Analytics has a line minutes after it was printed: ten for a job that ended well. */
const LOG_POLLS = { well: 40, failed: 20 };
const SECRET = "database-password";
/** The registry's sign-in for the container that sends a dump. */
const PUSH_SECRET = "dump-sign-in";
/** The job's one container, as the infrastructure has it. */
const DATA_CONTAINER = "data";
/** The first line of the task's program, which has its settings by then. */
const FIRST = /opscrew-data start /m;
const ENDED = /^(?:Succeeded|Failed|Stopped)$/;
const JOB_ID =
  /^\/subscriptions\/[^/?#]+\/resourceGroups\/([^/?#]+)\/providers\/Microsoft\.App\/jobs\/[^/?#]+$/i;
/** The job's own size, and that of a run with a file: 8 GiB of disk need more than one processor. */
export const DATA_TASK_SIZE = { cpu: 1, memory: "2Gi" } as const;
const FILE_SIZE = { cpu: 2, memory: "4Gi" } as const;
/** The folder of the file, where the database's container looks for it. */
const FILES = { name: "dump", path: "/data" } as const;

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
    readonly call: TaskVaultTools["call"];
    readonly finished: (started: ArmAnswer, what: string) => Promise<unknown>;
    readonly refused: (what: string, answer: Answer, group: string) => Error;
    readonly vaultRoleHint: (vault: string) => string;
    readonly apiVersions: { readonly containerApps: string; readonly vault: string };
    /** A sign-in that writes to the move's repository in the task's registry, for about an hour. */
    readonly dumpToken: (task: unknown) => Promise<string>;
    readonly deps: Pick<ManagedCloudConnectorDeps, "redactor" | "warn" | "maxPollAttempts">;
    readonly sleep: (ms: number) => Promise<void>;
  },
  input: ManagedCloudDataTaskRun,
): Promise<ManagedCloudDataTaskEnd> {
  const { deps, sleep, refused } = tools;
  const { job, identity, vault, workspace, fetch_image: image } = recordOf(input.task);
  const group = typeof job === "string" ? JOB_ID.exec(job)?.[1] : undefined;
  if (
    typeof job !== "string" ||
    group === undefined ||
    !isVault(vault) ||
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
  /** Whether the run has a file, and which way it goes. */
  const loads = variables.DATA_FILE !== undefined && variables.DATA_JOB === "load";
  const dumps = variables.DATA_FILE !== undefined && variables.DATA_JOB === "dump";
  if (variables.DATA_FILE !== undefined && !loads && !dumps) {
    throw new AzureProviderError("INVALID_INPUT", "Only a load and a dump have a file.");
  }
  const registry = loads || dumps ? dumpPlace(input.task).host : "";
  deps.redactor.addLiteral(input.password, "database-password");
  const jobUrl = (path = "") => `${job}${path}?api-version=${tools.apiVersions.containerApps}`;
  const vaultTools: TaskVaultTools = {
    call: tools.call,
    vaultRoleHint: tools.vaultRoleHint,
    redact: (text) => deps.redactor.redact(text),
    apiVersion: tools.apiVersions.vault,
  };
  const login = taskSecret(vaultTools, vault, SECRET, "the database's login");
  const dumpKey = taskSecret(vaultTools, vault, DUMP_SECRET, "the key of the database's copy");
  const pushToken = taskSecret(vaultTools, vault, PUSH_SECRET, "the registry's sign-in");
  const vaultName = login.vault;

  /** The answer to a call to Azure's API that has to work. */
  async function arm(what: string, ...call: Parameters<typeof tools.arm>): Promise<ArmAnswer> {
    const answer = await tools.arm(...call);
    if (answer.status < 200 || answer.status >= 300) throw refused(what, answer, group ?? "");
    return answer;
  }

  /** What a run with a file has in the Key Vault: the file's key and, to send it, a sign-in. */
  interface FileSecrets {
    readonly key: string;
    readonly push?: string;
  }

  /** The job's containers for a run whose file `at` is for; `data` is the database's. */
  const withFile = (at: FileSecrets, data: Record<string, unknown>) => {
    const sends = at.push !== undefined;
    const env = {
      DUMP_REGISTRY: `https://${registry}`,
      DUMP_REPOSITORY,
      ...(sends
        ? { DATA_JOB: variables.DATA_JOB, DATA_RUN: input.run }
        : { DUMP_IDENTITY: identity, DATA_SHA256: variables.DATA_SHA256 ?? "" }),
      DATA_FILE: variables.DATA_FILE,
      DATA_DIR: FILES.path,
    };
    const shared = {
      resources: FILE_SIZE,
      volumeMounts: [{ volumeName: FILES.name, mountPath: FILES.path }],
    };
    const secret = (name: string, keyVaultUrl: string) => ({ name, keyVaultUrl, identity });
    const own = {
      name: sends ? "store" : "file",
      image,
      command: ["node"],
      args: ["-e", sends ? STORE_PROGRAM : DUMP_PROGRAM],
      env: [
        ...Object.entries(env).map(([name, value]) => ({ name, value })),
        { name: "DUMP_KEY", secretRef: DUMP_SECRET },
        ...(sends ? [{ name: "DUMP_TOKEN", secretRef: PUSH_SECRET }] : []),
      ],
      ...shared,
    };
    const database = { ...data, ...shared };
    // Azure runs the first ones to their end before the others.
    const [first, last] = sends ? [database, own] : [own, database];
    return {
      secrets: [
        secret(DUMP_SECRET, at.key),
        ...(at.push === undefined ? [] : [secret(PUSH_SECRET, at.push)]),
      ],
      template: {
        initContainers: [first],
        containers: [last],
        volumes: [{ name: FILES.name, storageType: "EmptyDir" }],
      },
    };
  };

  /** Gives the job what a run needs, or takes it out again. */
  async function settle(at?: string, file?: FileSecrets): Promise<void> {
    const what = "the data task's settings";
    const { json } = await arm("Azure didn't show the data task", "GET", jobUrl());
    const { configuration, template } = recordOf(recordOf(json).properties);
    const before = records(recordOf(template).initContainers);
    const containers = records(recordOf(template).containers);
    // A dump that was cut left the database's container before its own.
    const found = [...before, ...containers].find(({ name }) => name === DATA_CONTAINER);
    const env = Object.entries(variables).map(([name, value]) => ({ name, value }));
    const data = {
      ...(found ?? containers[0]),
      env: at === undefined ? [] : [...env, { name: "DATA_PASSWORD", secretRef: SECRET }],
    };
    const files = file === undefined ? undefined : withFile(file, data);
    // Also what a run that was cut left there.
    const plain =
      before.length === 0
        ? { containers: [data] }
        : {
            initContainers: [],
            containers: [{ ...data, resources: DATA_TASK_SIZE, volumeMounts: [] }],
            volumes: [],
          };
    const changed = await arm(`Azure didn't take ${what}`, "PATCH", jobUrl(), {
      properties: {
        configuration: {
          ...recordOf(configuration),
          secrets:
            at === undefined
              ? []
              : [{ name: SECRET, keyVaultUrl: at, identity }, ...(files?.secrets ?? [])],
        },
        template: { ...recordOf(template), ...(files?.template ?? plain) },
      },
    });
    await tools.finished(changed, what);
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
  async function checkOwn(name: string, own: string): Promise<void> {
    for (let poll = 0; poll < SILENT_POLLS; poll++) {
      const its = await executions("Azure didn't show the run of the data task")
        .then((all) => all.find((one) => one.name === name))
        .catch(() => undefined);
      if (its !== undefined) {
        if (isOwn(its)) return;
        theirs = own;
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

  /** The key of the run's file, and for a dump also a new sign-in to send it with. */
  async function fileSecrets(): Promise<FileSecrets | undefined> {
    if (dumps) {
      const key = randomBytes(32).toString("base64");
      deps.redactor.addLiteral(key, "dump-key");
      const token = await tools.dumpToken(input.task);
      // The key stays until the dump is deleted: the new server opens the file with it.
      return { key: await dumpKey.put(key), push: await pushToken.put(token) };
    }
    if (!loads) return undefined;
    const key = await dumpKey.newest();
    if (key !== undefined) return { key };
    throw new AzureProviderError(
      "PHASE_PRECONDITION",
      "The copy of the database that the data task should load is no longer at Azure. Nothing was started.",
      { hint: "Run this command again: it sends the copy again." },
    );
  }

  async function start(): Promise<string> {
    const file = await fileSecrets();
    const id = await login.put(input.password);
    // The version is part of the address: Azure may still have an earlier login under the name.
    await settle(id, file);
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
    forgotten = await login.disable().then(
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
    await login.disable(theirs).catch(() => {
      deps.warn?.(
        `OpsCrew couldn't turn off the password of the app's database in the Key Vault ${vaultName}, where it was for the data task. The next run does it, or disable the versions of its secret ${SECRET} there yourself.`,
      );
    });
    // It ends within the hour by itself, so one that stays is no reason to stop.
    if (dumps) await pushToken.disable().catch(() => undefined);
    if (theirs === undefined) {
      await settle().catch(() => {
        deps.warn?.(
          `OpsCrew couldn't take the settings of this run out of the data task's job ${job.split("/").at(-1)}. The next run does it.`,
        );
      });
    }
  }
}
