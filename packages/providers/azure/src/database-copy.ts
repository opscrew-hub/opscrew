/**
 * An app's Flexible Server and its throwaway copies (feature 104, plan.md decisions 6 and 7): what
 * a restore drill makes, finds again and deletes. A copy is ours only by its tags.
 */
import type {
  ManagedCloudConnector,
  ManagedCloudConnectorDeps,
  ManagedCloudDatabase,
  ManagedCloudMarks,
} from "@opscrew/contracts";
import { AzureProviderError } from "./connector";
import { azureDatabaseServerUsd } from "./pricing";

/** How often Azure is asked about a copy: every 15 seconds, for two hours at most. */
const POLL_MS = 15_000;
const POLLS = 480;
/** The polls in a row without an answer after which the wait ends. */
const SILENT_POLLS = 8;
const PAGES = 50;
const ARM_BASE = "https://management.azure.com";
/** The sizes' names in the infrastructure files, and in the prices, start with their tier. */
const TIERS: Readonly<Record<string, string>> = {
  Burstable: "B_",
  GeneralPurpose: "GP_",
  MemoryOptimized: "MO_",
};

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
  readonly headers: Headers;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown) => (isRecord(value) ? value : {});
const succeeded = ({ status }: Answer) => status >= 200 && status < 300;

const hasMarks = (tags: unknown, marks: ManagedCloudMarks) =>
  Object.keys(marks).length > 0 &&
  Object.entries(marks).every(([name, value]) => recordOf(tags)[name] === value);

/** The connector's methods for a database and its copies. */
export function azureDatabaseCopies(tools: {
  readonly arm: (
    method: "GET" | "PUT" | "DELETE",
    path: string,
    payload?: unknown,
  ) => Promise<Answer>;
  readonly api: (service: string) => {
    readonly engine: "postgres" | "mysql";
    readonly namespace: string;
    readonly apiVersion: string;
    readonly restoreTime: string;
  };
  readonly groupOf: (server: string, namespace: string) => Promise<string>;
  readonly refused: (what: string, answer: Answer, group: string) => Error;
  readonly finished: (
    started: Answer,
    what: string,
    wait: { polls: number; ms: number; silent: number; stop?: AbortSignal | undefined },
  ) => Promise<unknown>;
  readonly deps: Pick<ManagedCloudConnectorDeps, "maxPollAttempts">;
  readonly sleep: (ms: number) => Promise<void>;
}) {
  const { arm, api, groupOf, refused, finished, deps, sleep } = tools;
  const polls = deps.maxPollAttempts ?? POLLS;
  const wait = { polls, ms: POLL_MS, silent: SILENT_POLLS };

  /** The database's own server, with the paths beside it. */
  async function source({ service, instance }: ManagedCloudDatabase) {
    const { engine, namespace, apiVersion, restoreTime } = api(service);
    const group = await groupOf(instance, namespace);
    const servers = `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(group)}/providers/${namespace}/flexibleServers`;
    const path = (rest = "") => `${servers}${rest}?api-version=${apiVersion}`;
    const ofServer = (id: string, rest = "") => path(`/${encodeURIComponent(id)}${rest}`);
    return { engine, restoreTime, group, path, ofServer };
  }

  async function show(where: Awaited<ReturnType<typeof source>>, id: string) {
    const answer = await arm("GET", where.ofServer(id));
    if (!succeeded(answer)) {
      throw refused(`Azure didn't show the database server ${id}`, answer, where.group);
    }
    const { id: path, location, sku, properties } = recordOf(answer.json);
    return { id: path, location, sku, properties: recordOf(properties) };
  }

  async function copies(
    input: ManagedCloudDatabase,
    marks: ManagedCloudMarks,
    namePrefix?: string,
  ) {
    const where = await source(input);
    const found: Record<string, unknown>[] = [];
    let next: string | undefined = where.path();
    for (let page = 0; page < PAGES && next !== undefined; page++) {
      const answer: Answer = await arm("GET", next);
      if (!succeeded(answer)) {
        throw refused("Azure didn't list the database servers of the app", answer, where.group);
      }
      const { value, nextLink } = recordOf(answer.json);
      if (Array.isArray(value)) found.push(...value.filter(isRecord));
      const link = typeof nextLink === "string" ? nextLink : "";
      if (link !== "" && !link.startsWith(`${ARM_BASE}/`)) break;
      next = link === "" ? undefined : link.slice(ARM_BASE.length);
    }
    if (next !== undefined) {
      // Never "there is none" from a list that was cut.
      throw new AzureProviderError(
        "PROVIDER_ERROR",
        "Azure's list of the app's database servers goes on where OpsCrew doesn't read it, so OpsCrew can't tell whether a throwaway copy is among them.",
      );
    }
    return found.filter(
      ({ name, tags }) =>
        typeof name === "string" &&
        name !== input.instance &&
        (hasMarks(tags, marks) || (namePrefix !== undefined && name.startsWith(namePrefix))),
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
    async deleteSnapshot({ snapshotId, ...input }) {
      const where = await source(input);
      if (where.engine === "mysql") {
        // `Microsoft.DBforMySQL` has an operation for it only in preview versions.
        throw new AzureProviderError(
          "INVALID_INPUT",
          "Azure can't delete a single backup of a MySQL database. Nothing was changed.",
        );
      }
      const answer = await arm(
        "DELETE",
        where.ofServer(input.instance, `/backups/${encodeURIComponent(snapshotId)}`),
      );
      if (answer.status === 404 || answer.status === 204) return "already gone";
      if (!succeeded(answer)) {
        throw refused(`Azure didn't delete the backup ${snapshotId}`, answer, where.group);
      }
      await finished(answer, "the deletion of the backup", wait);
      return "deleted";
    },

    async readDatabase(input) {
      const { sku, properties } = await show(await source(input), input.instance);
      const { name, tier } = recordOf(sku);
      const size = `${TIERS[String(tier)] ?? ""}${String(name ?? "")}`;
      const storageGb = Number(recordOf(properties.storage).storageSizeGB ?? 0);
      const monthlyUsd = azureDatabaseServerUsd(input.service, size, storageGb, input.region);
      return {
        size,
        storageGb,
        keepsDays: Number(recordOf(properties.backup).backupRetentionDays ?? 0),
        ...(monthlyUsd === undefined ? {} : { monthlyUsd }),
        ...(typeof properties.version === "string" ? { version: properties.version } : {}),
      };
    },

    async listDatabaseCopies({ marks, namePrefix, ...input }) {
      return (await copies(input, marks, namePrefix)).map(({ name, tags, systemData }) => {
        const { createdAt } = recordOf(systemData);
        return {
          id: String(name),
          marks: Object.fromEntries(
            Object.entries(recordOf(tags)).map(([key, value]) => [key, String(value)]),
          ),
          ...(typeof createdAt === "string" ? { createdAt } : {}),
        };
      });
    },

    async makeDatabaseCopy({ marks, copyId, takenAt, onRequest, stop, ...input }) {
      const goOn = () => {
        if (stop?.aborted === true) {
          throw new AzureProviderError("COMMAND_FAILED", "The restore was stopped.");
        }
      };
      const where = await source(input);
      const { id, location, sku, properties } = await show(where, input.instance);
      const network = recordOf(properties.network);
      const zone =
        where.engine === "mysql" ? "privateDnsZoneResourceId" : "privateDnsZoneArmResourceId";
      const [subnet, dns] = [network.delegatedSubnetResourceId, network[zone]];
      if (typeof subnet !== "string" || typeof dns !== "string") {
        throw new AzureProviderError(
          "PHASE_PRECONDITION",
          "The app's database isn't in its private network, so a copy of it would be on the internet or out of reach. Nothing was made.",
          {
            hint: "Put the database in the private network with `opscrew design --set guardrails.privateDatabase=true`, then `opscrew provision`.",
          },
        );
      }
      goOn();
      onRequest?.("sent");
      const started = await arm("PUT", where.ofServer(copyId), {
        location,
        tags: marks,
        sku,
        properties: {
          createMode: "PointInTimeRestore",
          sourceServerResourceId: id,
          [where.restoreTime]: takenAt,
          network: {
            publicNetworkAccess: "Disabled",
            delegatedSubnetResourceId: subnet,
            [zone]: dns,
          },
        },
      });
      if (!succeeded(started)) {
        if (started.status < 500) onRequest?.("refused");
        throw refused("Azure didn't restore the backup into a copy", started, where.group);
      }
      await finished(started, `the restore into ${copyId}`, { ...wait, stop });
      let silent = 0;
      for (let poll = 0; poll < polls; poll++) {
        goOn();
        const its = await show(where, copyId).catch((error: unknown) => {
          if (++silent >= SILENT_POLLS) throw error;
          return undefined;
        });
        if (its !== undefined) silent = 0;
        const host = its?.properties.fullyQualifiedDomainName;
        if (its?.properties.state === "Ready" && typeof host === "string") {
          return {
            instance: `${where.group}/${where.engine === "mysql" ? "mysql" : "postgresql"}/${copyId}`,
            host,
            port: where.engine === "mysql" ? "3306" : "5432",
          };
        }
        await sleep(POLL_MS);
      }
      throw new AzureProviderError(
        "PROVIDER_ERROR",
        `Azure didn't finish the copy ${copyId} in the two hours OpsCrew waits.`,
      );
    },

    async deleteDatabaseCopy({ marks, copyId, ...input }) {
      const its = (await copies(input, marks)).find(({ name }) => name === copyId);
      if (its === undefined || recordOf(its.properties).state === "Dropping") return;
      const where = await source(input);
      const answer = await arm("DELETE", where.ofServer(copyId));
      if (succeeded(answer) || answer.status === 404) return;
      throw refused(`Azure didn't delete the copy ${copyId}`, answer, where.group);
    },
  };
  return methods;
}
