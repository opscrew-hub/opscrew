/**
 * An app's Cloud SQL instance and its throwaway copies (feature 104, plan.md decisions 6 and 7):
 * what a restore drill makes, finds again and deletes. A copy is ours only by its labels, which a
 * new instance has from its first moment and a clone would take from the app's: so a copy is an
 * instance of its own that the backup is restored into.
 */
import type {
  ManagedCloudConnector,
  ManagedCloudConnectorDeps,
  ManagedCloudDatabase,
  ManagedCloudMarks,
} from "@opscrew/contracts";
import { gcpDatabaseServerUsd } from "./app-services";
import { GcpProviderError } from "./connector";

/** How often Google Cloud is asked about a copy: every 15 seconds, for two hours at most. */
const POLL_MS = 15_000;
const POLLS = 480;
/** The polls in a row without an answer after which the wait ends. */
const SILENT_POLLS = 8;
const PAGES = 50;
const BASE = "https://sqladmin.googleapis.com/v1/projects/{projectId}";

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown) => (isRecord(value) ? value : {});
const records = (value: unknown) => (Array.isArray(value) ? value : []).filter(isRecord);
const succeeded = ({ status }: Answer) => status >= 200 && status < 300;
const instanceUrl = (id: string, rest = "") => `${BASE}/instances/${encodeURIComponent(id)}${rest}`;

const hasMarks = (labels: unknown, marks: ManagedCloudMarks) =>
  Object.keys(marks).length > 0 &&
  Object.entries(marks).every(([name, value]) => recordOf(labels)[name] === value);

/** The connector's methods for a database and its copies. */
export function gcpDatabaseCopies(tools: {
  readonly fetch: (
    method: "GET" | "POST" | "DELETE",
    url: string,
    payload?: unknown,
  ) => Promise<Answer>;
  readonly refused: (what: string, answer: Answer, permission?: string) => Error;
  readonly deps: Pick<ManagedCloudConnectorDeps, "maxPollAttempts">;
  readonly sleep: (ms: number) => Promise<void>;
}) {
  const { fetch, refused, deps, sleep } = tools;

  /** The answer to a call that has to work. */
  async function ask(what: string, permission: string, ...call: Parameters<typeof fetch>) {
    const answer = await fetch(...call);
    if (!succeeded(answer)) throw refused(what, answer, permission);
    return recordOf(answer.json);
  }

  const show = (id: string) =>
    ask(
      `Cloud SQL didn't show the instance ${id}`,
      "cloudsql.instances.get",
      "GET",
      instanceUrl(id),
    );

  /** Waits until the operation `started` has done `what`. */
  async function finished(
    started: Record<string, unknown>,
    what: string,
    stop?: AbortSignal,
  ): Promise<void> {
    const url = `${BASE}/operations/${encodeURIComponent(String(started.name))}`;
    let silent = 0;
    for (let poll = 0; poll < (deps.maxPollAttempts ?? POLLS); poll++) {
      if (stop?.aborted === true) {
        throw new GcpProviderError("COMMAND_FAILED", `OpsCrew stopped waiting for ${what}.`);
      }
      // Two hours outlast a lost connection.
      const its = await ask(
        `Cloud SQL didn't say whether it finished ${what}`,
        "cloudsql.instances.get",
        "GET",
        url,
      ).catch((error: unknown) => {
        if (++silent >= SILENT_POLLS) throw error;
        return undefined;
      });
      if (its !== undefined) silent = 0;
      if (its?.status === "DONE") {
        if (its.error === undefined) return;
        throw refused(`Cloud SQL couldn't finish ${what}`, {
          status: 200,
          text: JSON.stringify(its.error),
        });
      }
      await sleep(POLL_MS);
    }
    throw new GcpProviderError(
      "PROVIDER_ERROR",
      `Cloud SQL didn't finish ${what} in the two hours OpsCrew waits.`,
    );
  }

  async function copies(
    input: ManagedCloudDatabase,
    marks: ManagedCloudMarks,
    namePrefix?: string,
  ) {
    const found: Record<string, unknown>[] = [];
    let token = "";
    for (let page = 0; page < PAGES; page++) {
      const { items, nextPageToken, warnings } = await ask(
        "Cloud SQL didn't list the project's instances",
        "cloudsql.instances.list",
        "GET",
        `${BASE}/instances${token === "" ? "" : `?pageToken=${encodeURIComponent(token)}`}`,
      );
      // A copy is made in its app's region, so another one that is out says nothing about it.
      const missing = records(warnings).find(
        ({ code, region }) =>
          code === "MAX_RESULTS_EXCEEDS_LIMIT" ||
          (code === "REGION_UNREACHABLE" &&
            (typeof region !== "string" || region === input.region)),
      );
      if (missing !== undefined) {
        // Never "there is none" from a list that Google says may be incomplete.
        const region = typeof missing.region === "string" ? ` of ${missing.region}` : "";
        throw new GcpProviderError(
          "PROVIDER_ERROR",
          `Google Cloud's list of instances is incomplete now: it can't show those${region}.`,
        );
      }
      found.push(...records(items));
      token = typeof nextPageToken === "string" ? nextPageToken : "";
      if (token === "") {
        return found.filter(
          ({ name, settings }) =>
            typeof name === "string" &&
            name !== input.instance &&
            (hasMarks(recordOf(settings).userLabels, marks) ||
              (namePrefix !== undefined && name.startsWith(namePrefix))),
        );
      }
    }
    // Never "there is none" from a list that was cut.
    throw new GcpProviderError(
      "PROVIDER_ERROR",
      "The project has more Cloud SQL instances than OpsCrew reads, so it can't tell whether a throwaway copy is among them.",
    );
  }

  const methods: Pick<
    Required<ManagedCloudConnector>,
    | "deleteSnapshot"
    | "readDatabase"
    | "listDatabaseCopies"
    | "makeDatabaseCopy"
    | "deleteDatabaseCopy"
  > = {
    async deleteSnapshot({ instance, snapshotId }) {
      const answer = await fetch(
        "DELETE",
        instanceUrl(instance, `/backupRuns/${encodeURIComponent(snapshotId)}`),
      );
      if (answer.status === 404) return "already gone";
      if (!succeeded(answer)) {
        throw refused(
          `Cloud SQL didn't delete the backup ${snapshotId}`,
          answer,
          "cloudsql.backupRuns.delete",
        );
      }
      await finished(recordOf(answer.json), "the deletion of the backup");
      return "deleted";
    },

    async readDatabase({ instance, region }) {
      const its = await show(instance);
      const settings = recordOf(its.settings);
      const { enabled, backupRetentionSettings } = recordOf(settings.backupConfiguration);
      const size = String(settings.tier ?? "");
      const storageGb = Number(settings.dataDiskSizeGb ?? 0);
      const monthlyUsd = gcpDatabaseServerUsd(size, storageGb, region);
      return {
        size,
        storageGb,
        // Google counts the backups it keeps, and makes one a day.
        keepsDays:
          enabled === true ? Number(recordOf(backupRetentionSettings).retainedBackups ?? 7) : 0,
        ...(monthlyUsd === undefined ? {} : { monthlyUsd }),
        ...(typeof its.databaseVersion === "string" ? { version: its.databaseVersion } : {}),
      };
    },

    async listDatabaseCopies({ marks, namePrefix, ...input }) {
      return (await copies(input, marks, namePrefix)).map(({ name, settings, createTime }) => ({
        id: String(name),
        marks: Object.fromEntries(
          Object.entries(recordOf(recordOf(settings).userLabels)).map(([key, value]) => [
            key,
            String(value),
          ]),
        ),
        ...(typeof createTime === "string" ? { createdAt: createTime } : {}),
      }));
    },

    async makeDatabaseCopy({ marks, copyId, snapshotId, onRequest, stop, ...input }) {
      const { databaseVersion, region, project, ...own } = await show(input.instance);
      const settings = recordOf(own.settings);
      const network = recordOf(settings.ipConfiguration);
      if (typeof network.privateNetwork !== "string" || network.privateNetwork === "") {
        throw new GcpProviderError(
          "PHASE_PRECONDITION",
          "The app's database isn't in its private network, so a copy of it would be on the internet or out of reach. Nothing was made.",
          {
            hint: "Put the database in the private network with `opscrew design --set guardrails.privateDatabase=true`, then `opscrew provision`.",
          },
        );
      }
      const optional = (from: Record<string, unknown>, names: readonly string[]) =>
        Object.fromEntries(
          names.flatMap((name) => (from[name] === undefined ? [] : [[name, from[name]]])),
        );
      if (stop?.aborted === true) {
        throw new GcpProviderError("COMMAND_FAILED", "The restore was stopped.");
      }
      onRequest?.("sent");
      const made = await fetch("POST", `${BASE}/instances`, {
        name: copyId,
        region,
        databaseVersion,
        settings: {
          ...optional(settings, ["tier", "edition", "dataDiskSizeGb", "dataDiskType"]),
          ...optional(settings, ["databaseFlags"]),
          availabilityType: "ZONAL",
          activationPolicy: "ALWAYS",
          deletionProtectionEnabled: false,
          backupConfiguration: { enabled: false },
          userLabels: marks,
          ipConfiguration: {
            ipv4Enabled: false,
            ...optional(network, ["privateNetwork", "sslMode", "allocatedIpRange"]),
          },
        },
      });
      if (!succeeded(made)) {
        if (made.status < 500) onRequest?.("refused");
        throw refused("Cloud SQL didn't make the copy", made, "cloudsql.instances.create");
      }
      await finished(recordOf(made.json), `the copy ${copyId}`, stop);
      const restored = await ask(
        "Cloud SQL didn't restore the backup into the copy",
        "cloudsql.instances.restoreBackup",
        "POST",
        instanceUrl(copyId, "/restoreBackup"),
        {
          restoreBackupContext: {
            backupRunId: snapshotId,
            instanceId: input.instance,
            ...(project === undefined ? {} : { project }),
          },
        },
      );
      await finished(restored, `the restore into the copy ${copyId}`, stop);
      const { ipAddresses } = await show(copyId);
      const host = records(ipAddresses).find(({ type }) => type === "PRIVATE")?.ipAddress;
      if (typeof host === "string") {
        return { instance: copyId, host, port: input.service.includes("mysql") ? "3306" : "5432" };
      }
      throw new GcpProviderError(
        "PROVIDER_ERROR",
        `Cloud SQL gave the copy ${copyId} no address in the app's private network.`,
      );
    },

    async deleteDatabaseCopy({ marks, copyId, ...input }) {
      const its = (await copies(input, marks)).find(({ name }) => name === copyId);
      if (its === undefined || its.state === "PENDING_DELETE") return;
      const answer = await fetch("DELETE", instanceUrl(copyId));
      if (succeeded(answer) || answer.status === 404) return;
      throw refused(
        `Cloud SQL didn't delete the copy ${copyId}`,
        answer,
        "cloudsql.instances.delete",
      );
    },
  };
  return methods;
}
